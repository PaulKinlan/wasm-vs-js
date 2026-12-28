// graphics-gltf-viewer Dart WasmGC kernel — exact mirror of viewer.c.
//
// Validates the pinned Avocado.gltf JSON fixture (exact RFC 8259 parser +
// length/FNV-1a check), runs the 600-frame fixed-point animation, triangle
// picking, and 96x96 software rasterization, and writes the 22,137,712-byte
// controlled output block (28 u32 header words + 600*8 i32 frame words +
// 600*96*96*4 RGBA bytes) into an internal WasmGC buffer exposed via
// `output_bytes()` (mirroring `output_ptr()` in viewer.c).
//
// The JSON, the mesh, the texture and the animation table are copied into
// Dart lists before timing (stage_validate_gltf, stage_run), as the
// linear-memory variants run on a copy in their memory; the harness then
// times validate_gltf_staged and run_staged, which take no arguments.
//
// Dart ints are 64-bit signed: int64 edge functions and div_trunc (~/) match
// C directly, while 32-bit unsigned FNV-1a mixes are masked with `& 0xFFFFFFFF`.

import 'dart:js_interop';
import 'dart:typed_data';

const int _frames = 600;
const int _width = 96;
const int _height = 96;
const int _retainedFrames = 600;
const int _headerWords = 28;
const int _frameWords = 8;
const int _rotScale = 1048576;
const int _normalScale = 32767;
const int _fixtureBytes = 3083;
const int _fixtureFnv1a = 0xea7d57a4;
const int _framePixelBytes = _width * _height * 4;
const int _pixelBaseOffset = (_headerWords + _frames * _frameWords) * 4;
const int _outputBytes = _pixelBaseOffset + _retainedFrames * _framePixelBytes;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class ViewerKernels {
  Uint8List _json = Uint8List(4096);
  int _jp = 0;
  int _jend = 0;
  int _jdepth = 0;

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

  // The per-vertex scratch lists, allocated when the mesh is staged.
  static Int32List _sx = Int32List(0);
  static Int32List _sy = Int32List(0);
  static Int32List _sz = Int32List(0);
  static Int32List _rny = Int32List(0);

  final Int32List _depthbuf = Int32List(_width * _height);
  final Uint8List _framePixels = Uint8List(_framePixelBytes);

  final Uint8List _out = Uint8List(_outputBytes);
  late final Uint32List _outHeaderWords =
      Uint32List.view(_out.buffer, 0, _headerWords);
  late final Int32List _outFrameWords =
      Int32List.view(_out.buffer, _headerWords * 4, _frames * _frameWords);

  int _hashWord(int h, int v) => ((h ^ (v & _u32)) * 16777619) & _u32;

  int _edge(int ax, int ay, int bx, int by, int px, int py) =>
      (px - ax) * (by - ay) - (py - ay) * (bx - ax);

  bool _isPick(int f) => f >= 25 && f <= 575 && ((f - 25) % 50) == 0;

  int _min3(int a, int b, int c) {
    final m = a < b ? a : b;
    return m < c ? m : c;
  }

  int _max3(int a, int b, int c) {
    final m = a > b ? a : b;
    return m > c ? m : c;
  }

  // --- RFC 8259 JSON validator (mirrors viewer.c) --------------------------

  void _jsonWs() {
    while (_jp < _jend) {
      final c = _json[_jp];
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
    if (_jp >= _jend || _json[_jp] != 0x22 /* '"' */) return false;
    _jp++;
    while (_jp < _jend) {
      var c = _json[_jp++];
      if (c == 0x22) return true;
      if (c < 0x20) return false;
      if (c == 0x5c /* '\\' */) {
        if (_jp >= _jend) return false;
        c = _json[_jp++];
        if (c == 0x75 /* 'u' */) {
          for (var i = 0; i < 4; i++) {
            if (_jp >= _jend || !_jsonHex(_json[_jp++])) return false;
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
    final start = _jp;
    if (_jp < _jend && _json[_jp] == 0x2d /* '-' */) _jp++;
    if (_jp >= _jend) return false;
    if (_json[_jp] == 0x30 /* '0' */) {
      _jp++;
    } else {
      if (_json[_jp] < 0x31 || _json[_jp] > 0x39) return false;
      while (_jp < _jend && _json[_jp] >= 0x30 && _json[_jp] <= 0x39) _jp++;
    }
    if (_jp < _jend && _json[_jp] == 0x2e /* '.' */) {
      _jp++;
      if (_jp >= _jend || _json[_jp] < 0x30 || _json[_jp] > 0x39) return false;
      while (_jp < _jend && _json[_jp] >= 0x30 && _json[_jp] <= 0x39) _jp++;
    }
    if (_jp < _jend && (_json[_jp] == 0x65 || _json[_jp] == 0x45)) {
      _jp++;
      if (_jp < _jend && (_json[_jp] == 0x2b || _json[_jp] == 0x2d)) _jp++;
      if (_jp >= _jend || _json[_jp] < 0x30 || _json[_jp] > 0x39) return false;
      while (_jp < _jend && _json[_jp] >= 0x30 && _json[_jp] <= 0x39) _jp++;
    }
    return _jp > start;
  }

  bool _jsonLiteral(String s) {
    for (var i = 0; i < s.length; i++) {
      if (_jp >= _jend || _json[_jp++] != s.codeUnitAt(i)) return false;
    }
    return true;
  }

  bool _jsonArray() {
    if (_jdepth++ >= 64 || _jp >= _jend || _json[_jp++] != 0x5b /* '[' */) {
      return false;
    }
    _jsonWs();
    if (_jp < _jend && _json[_jp] == 0x5d /* ']' */) {
      _jp++;
      _jdepth--;
      return true;
    }
    for (;;) {
      if (!_jsonValue()) return false;
      _jsonWs();
      if (_jp >= _jend) return false;
      if (_json[_jp] == 0x5d) {
        _jp++;
        _jdepth--;
        return true;
      }
      if (_json[_jp++] != 0x2c /* ',' */) return false;
      _jsonWs();
    }
  }

  bool _jsonObject() {
    if (_jdepth++ >= 64 || _jp >= _jend || _json[_jp++] != 0x7b /* '{' */) {
      return false;
    }
    _jsonWs();
    if (_jp < _jend && _json[_jp] == 0x7d /* '}' */) {
      _jp++;
      _jdepth--;
      return true;
    }
    for (;;) {
      if (!_jsonString()) return false;
      _jsonWs();
      if (_jp >= _jend || _json[_jp++] != 0x3a /* ':' */) return false;
      _jsonWs();
      if (!_jsonValue()) return false;
      _jsonWs();
      if (_jp >= _jend) return false;
      if (_json[_jp] == 0x7d) {
        _jp++;
        _jdepth--;
        return true;
      }
      if (_json[_jp++] != 0x2c /* ',' */) return false;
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
  /// reads it through `_json`, as viewer.c's parser reads the module's heap
  /// through a pointer. The kernel does not modify its input, so nothing is
  /// restored.
  @JSExport('validate_gltf_staged')
  int validateGltfStaged() {
    final gltf = _gltf;
    final len = _gltfLen;
    if (len < 0) return -1;
    _json = gltf;
    _jp = 0;
    _jend = len;
    _jdepth = 0;
    if (!_jsonValue()) return -2;
    _jsonWs();
    if (_jp != _jend) return -3;
    var hash = 2166136261;
    for (var i = 0; i < len; i++) {
      hash = ((hash ^ _json[i]) * 16777619) & _u32;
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
    _pos = Int32List(vertexCount * 3)
      ..setRange(0, vertexCount * 3, posJs.toDart);
    _norm = Int32List(vertexCount * 3)
      ..setRange(0, vertexCount * 3, normJs.toDart);
    _uv = Int32List(vertexCount * 2)
      ..setRange(0, vertexCount * 2, uvJs.toDart);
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
    final framePixels = _framePixels;
    final out = _out;
    final words = _outHeaderWords;
    final frameWords = _outFrameWords;
    final triCount = indexCount ~/ 3;

    var visibleTotal = 0;
    var pickHits = 0;
    var transformHash = 2166136261;
    var drawHash = 2166136261;
    var rasterized = 0;

    for (var frame = 0; frame < _frames; frame++) {
      final aBase = frame * 3;
      final co = anim[aBase];
      final si = anim[aBase + 1];
      final bounce = anim[aBase + 2];
      var minx = 2147483647;
      var miny = 2147483647;
      var maxx = -2147483648;
      var maxy = -2147483648;

      for (var i = 0; i < vertexCount; i++) {
        final p = i * 3;
        final x = -pos[p];
        final y = -pos[p + 1] + bounce;
        final z = pos[p + 2];
        final rx = (x * co - z * si) ~/ _rotScale;
        final rz = (x * si + z * co) ~/ _rotScale;
        final depth = 2000000 + rz;
        final vx = 48 + (rx * 1000) ~/ depth;
        final vy = 58 - (y * 1000) ~/ depth;
        sx[i] = vx;
        sy[i] = vy;
        sz[i] = depth;
        rny[i] = -norm[p + 1];
        if (vx < minx) minx = vx;
        if (vy < miny) miny = vy;
        if (vx > maxx) maxx = vx;
        if (vy > maxy) maxy = vy;
        transformHash = _hashWord(transformHash, vx);
        transformHash = _hashWord(transformHash, vy);
        transformHash = _hashWord(transformHash, depth);
      }

      var visible = 0;
      var picked = -1;
      var bestDepth = 2147483647;
      final pick = _isPick(frame);
      final pickx = 48 + (((frame ~/ 50) % 3) - 1) * 4;
      final picky = 70 + ((frame ~/ 50) % 2) * 6;

      for (var tri = 0; tri < triCount; tri++) {
        final tBase = tri * 3;
        final a = ind[tBase];
        final b = ind[tBase + 1];
        final c = ind[tBase + 2];
        final sxa = sx[a], sya = sy[a];
        final sxb = sx[b], syb = sy[b];
        final sxc = sx[c], syc = sy[c];
        final area = _edge(sxa, sya, sxb, syb, sxc, syc);
        if (area >= 0) continue;
        visible++;
        drawHash = _hashWord(drawHash, tri);
        drawHash = _hashWord(drawHash, frame);
        if (pick) {
          final e0 = _edge(sxa, sya, sxb, syb, pickx, picky);
          final e1 = _edge(sxb, syb, sxc, syc, pickx, picky);
          final e2 = _edge(sxc, syc, sxa, sya, pickx, picky);
          if (e0 <= 0 && e1 <= 0 && e2 <= 0) {
            final d = (sz[a] + sz[b] + sz[c]) ~/ 3;
            if (d < bestDepth) {
              bestDepth = d;
              picked = tri;
            }
          }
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

      depthbuf.fillRange(0, _width * _height, 2147483647);
      framePixels.fillRange(0, _framePixelBytes, 0);

      for (var tri = 0; tri < triCount; tri++) {
        final tBase = tri * 3;
        final a = ind[tBase];
        final b = ind[tBase + 1];
        final c = ind[tBase + 2];
        final sxa = sx[a], sya = sy[a];
        final sxb = sx[b], syb = sy[b];
        final sxc = sx[c], syc = sy[c];
        final area = _edge(sxa, sya, sxb, syb, sxc, syc);
        if (area >= 0) continue;
        var lox = _min3(sxa, sxb, sxc);
        var hix = _max3(sxa, sxb, sxc);
        var loy = _min3(sya, syb, syc);
        var hiy = _max3(sya, syb, syc);
        if (lox < 0) lox = 0;
        if (hix > 95) hix = 95;
        if (loy < 0) loy = 0;
        if (hiy > 95) hiy = 95;
        final depth = (sz[a] + sz[b] + sz[c]) ~/ 3;
        var u = (uv[a * 2] * 63) ~/ 65535;
        var v = (uv[a * 2 + 1] * 63) ~/ 65535;
        if (u < 0) u = 0;
        if (u > 63) u = 63;
        if (v < 0) v = 0;
        if (v > 63) v = 63;
        final ti = (v * 64 + u) * 4;
        var light = 128 + (rny[a] * 127) ~/ _normalScale;
        if (light < 64) light = 64;
        if (light > 255) light = 255;
        final tr = (texture[ti] * light) ~/ 255;
        final tg = (texture[ti + 1] * light) ~/ 255;
        final tb = (texture[ti + 2] * light) ~/ 255;

        for (var y = loy; y <= hiy; y++) {
          final rowBase = y * _width;
          for (var x = lox; x <= hix; x++) {
            final e0 = _edge(sxa, sya, sxb, syb, x, y);
            final e1 = _edge(sxb, syb, sxc, syc, x, y);
            final e2 = _edge(sxc, syc, sxa, sya, x, y);
            final pi = rowBase + x;
            if (e0 <= 0 && e1 <= 0 && e2 <= 0 && depth < depthbuf[pi]) {
              depthbuf[pi] = depth;
              final po = pi * 4;
              framePixels[po] = tr;
              framePixels[po + 1] = tg;
              framePixels[po + 2] = tb;
              framePixels[po + 3] = 255;
              rasterized++;
            }
          }
        }
      }

      final dstOff = _pixelBaseOffset + frame * _framePixelBytes;
      out.setRange(dstOff, dstOff + _framePixelBytes, framePixels);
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
