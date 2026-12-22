// Track B optimized Dart WasmGC kernel for crypto-file-integrity (SHA-256).
//
// Replaces boxed List<int> state/block/schedule arrays with reusable native
// WasmGC Uint32List/Uint8List buffers (zero per-block allocation), adds a
// zero-copy full-block fast path in sha256_update, and unrolls the 64-round
// compression 8x to eliminate per-round state shifts (100% bit-identical FIPS-180-4).
//
// The input is copied into a Dart Uint8List before timing
// (stage_sha256_update); the harness then times sha256_reset_staged /
// sha256_update_staged per chunk / sha256_finish_staged and reads the digest
// back with read_sha256_finish_out.

import 'dart:js_interop';
import 'dart:typed_data';

const int _u32 = 0xFFFFFFFF;

final Uint32List _kSha256 = Uint32List.fromList(const <int>[
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

final Uint32List _state = Uint32List(8);
final Uint8List _block = Uint8List(64);
final Uint32List _w = Uint32List(64);
int _blockLen = 0;
int _totalLen = 0;

void _compressFrom(Uint8List src, int off) {
  final w = _w;
  final k = _kSha256;
  final st = _state;

  for (int i = 0; i < 16; i++) {
    final j = off + (i << 2);
    w[i] = ((src[j] << 24) | (src[j + 1] << 16) | (src[j + 2] << 8) | src[j + 3]) & _u32;
  }
  for (int i = 16; i < 64; i++) {
    final x = w[i - 15];
    final y = w[i - 2];
    final s0 = (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) & _u32;
    final s1 = (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)) & _u32;
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & _u32;
  }

  int a = st[0], b = st[1], c = st[2], d = st[3];
  int e = st[4], f = st[5], g = st[6], h = st[7];

  for (int i = 0; i < 64; i += 8) {
    int s1, ch, t1, s0, maj;

    // Round i + 0: (a,b,c,d,e,f,g,h)
    s1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) & _u32;
    ch = (e & f) ^ ((~e) & g);
    t1 = (h + s1 + ch + k[i] + w[i]) & _u32;
    s0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) & _u32;
    maj = (a & b) ^ (a & c) ^ (b & c);
    d = (d + t1) & _u32;
    h = (t1 + s0 + maj) & _u32;

    // Round i + 1: (h,a,b,c,d,e,f,g)
    s1 = (((d >>> 6) | (d << 26)) ^ ((d >>> 11) | (d << 21)) ^ ((d >>> 25) | (d << 7))) & _u32;
    ch = (d & e) ^ ((~d) & f);
    t1 = (g + s1 + ch + k[i + 1] + w[i + 1]) & _u32;
    s0 = (((h >>> 2) | (h << 30)) ^ ((h >>> 13) | (h << 19)) ^ ((h >>> 22) | (h << 10))) & _u32;
    maj = (h & a) ^ (h & b) ^ (a & b);
    c = (c + t1) & _u32;
    g = (t1 + s0 + maj) & _u32;

    // Round i + 2: (g,h,a,b,c,d,e,f)
    s1 = (((c >>> 6) | (c << 26)) ^ ((c >>> 11) | (c << 21)) ^ ((c >>> 25) | (c << 7))) & _u32;
    ch = (c & d) ^ ((~c) & e);
    t1 = (f + s1 + ch + k[i + 2] + w[i + 2]) & _u32;
    s0 = (((g >>> 2) | (g << 30)) ^ ((g >>> 13) | (g << 19)) ^ ((g >>> 22) | (g << 10))) & _u32;
    maj = (g & h) ^ (g & a) ^ (h & a);
    b = (b + t1) & _u32;
    f = (t1 + s0 + maj) & _u32;

    // Round i + 3: (f,g,h,a,b,c,d,e)
    s1 = (((b >>> 6) | (b << 26)) ^ ((b >>> 11) | (b << 21)) ^ ((b >>> 25) | (b << 7))) & _u32;
    ch = (b & c) ^ ((~b) & d);
    t1 = (e + s1 + ch + k[i + 3] + w[i + 3]) & _u32;
    s0 = (((f >>> 2) | (f << 30)) ^ ((f >>> 13) | (f << 19)) ^ ((f >>> 22) | (f << 10))) & _u32;
    maj = (f & g) ^ (f & h) ^ (g & h);
    a = (a + t1) & _u32;
    e = (t1 + s0 + maj) & _u32;

    // Round i + 4: (e,f,g,h,a,b,c,d)
    s1 = (((a >>> 6) | (a << 26)) ^ ((a >>> 11) | (a << 21)) ^ ((a >>> 25) | (a << 7))) & _u32;
    ch = (a & b) ^ ((~a) & c);
    t1 = (d + s1 + ch + k[i + 4] + w[i + 4]) & _u32;
    s0 = (((e >>> 2) | (e << 30)) ^ ((e >>> 13) | (e << 19)) ^ ((e >>> 22) | (e << 10))) & _u32;
    maj = (e & f) ^ (e & g) ^ (f & g);
    h = (h + t1) & _u32;
    d = (t1 + s0 + maj) & _u32;

    // Round i + 5: (d,e,f,g,h,a,b,c)
    s1 = (((h >>> 6) | (h << 26)) ^ ((h >>> 11) | (h << 21)) ^ ((h >>> 25) | (h << 7))) & _u32;
    ch = (h & a) ^ ((~h) & b);
    t1 = (c + s1 + ch + k[i + 5] + w[i + 5]) & _u32;
    s0 = (((d >>> 2) | (d << 30)) ^ ((d >>> 13) | (d << 19)) ^ ((d >>> 22) | (d << 10))) & _u32;
    maj = (d & e) ^ (d & f) ^ (e & f);
    g = (g + t1) & _u32;
    c = (t1 + s0 + maj) & _u32;

    // Round i + 6: (c,d,e,f,g,h,a,b)
    s1 = (((g >>> 6) | (g << 26)) ^ ((g >>> 11) | (g << 21)) ^ ((g >>> 25) | (g << 7))) & _u32;
    ch = (g & h) ^ ((~g) & a);
    t1 = (b + s1 + ch + k[i + 6] + w[i + 6]) & _u32;
    s0 = (((c >>> 2) | (c << 30)) ^ ((c >>> 13) | (c << 19)) ^ ((c >>> 22) | (c << 10))) & _u32;
    maj = (c & d) ^ (c & e) ^ (d & e);
    f = (f + t1) & _u32;
    b = (t1 + s0 + maj) & _u32;

    // Round i + 7: (b,c,d,e,f,g,h,a)
    s1 = (((f >>> 6) | (f << 26)) ^ ((f >>> 11) | (f << 21)) ^ ((f >>> 25) | (f << 7))) & _u32;
    ch = (f & g) ^ ((~f) & h);
    t1 = (a + s1 + ch + k[i + 7] + w[i + 7]) & _u32;
    s0 = (((b >>> 2) | (b << 30)) ^ ((b >>> 13) | (b << 19)) ^ ((b >>> 22) | (b << 10))) & _u32;
    maj = (b & c) ^ (b & d) ^ (c & d);
    e = (e + t1) & _u32;
    a = (t1 + s0 + maj) & _u32;
  }

  st[0] = (st[0] + a) & _u32;
  st[1] = (st[1] + b) & _u32;
  st[2] = (st[2] + c) & _u32;
  st[3] = (st[3] + d) & _u32;
  st[4] = (st[4] + e) & _u32;
  st[5] = (st[5] + f) & _u32;
  st[6] = (st[6] + g) & _u32;
  st[7] = (st[7] + h) & _u32;
}

@JSExport()
class Sha256Kernels {
  static Uint8List _input = Uint8List(0);
  static Uint8List _digest = Uint8List(32);

  /// Copies the input into a Dart list. The harness calls this once, before
  /// timing, the way it writes the input into a linear-memory module.
  @JSExport('stage_sha256_update')
  void stageUpdate(JSUint8Array dataJs, int len) {
    _input = Uint8List(len)..setRange(0, len, dataJs.toDart);
  }

  /// The timed entry points, called in the sequence the harness calls the
  /// exports of a linear-memory module: reset, update per chunk, finish.
  @JSExport('sha256_reset_staged')
  void resetStaged() {
    _state[0] = 0x6a09e667;
    _state[1] = 0xbb67ae85;
    _state[2] = 0x3c6ef372;
    _state[3] = 0xa54ff53a;
    _state[4] = 0x510e527f;
    _state[5] = 0x9b05688c;
    _state[6] = 0x1f83d9ab;
    _state[7] = 0x5be0cd19;
    _blockLen = 0;
    _totalLen = 0;
  }

  /// Hashes one chunk of the staged input. The harness passes the chunk's
  /// offset and length, as it passes a pointer and a length to a
  /// linear-memory module.
  @JSExport('sha256_update_staged')
  void updateStaged(int start, int len) {
    final input = _input;
    final data = Uint8List.sublistView(input, start, start + len);
    _totalLen += len;
    int offset = 0;
    if (_blockLen > 0) {
      int take = 64 - _blockLen;
      if (take > len) take = len;
      for (int i = 0; i < take; i++) {
        _block[_blockLen + i] = data[i];
      }
      _blockLen += take;
      offset += take;
      if (_blockLen == 64) {
        _compressFrom(_block, 0);
        _blockLen = 0;
      }
    }
    while (len - offset >= 64) {
      _compressFrom(data, offset);
      offset += 64;
    }
    while (offset < len) {
      _block[_blockLen++] = data[offset++];
    }
  }

  @JSExport('sha256_finish_staged')
  void finishStaged() {
    final out = _digest;
    final bitLen = _totalLen * 8;
    _block[_blockLen++] = 0x80;
    if (_blockLen > 56) {
      while (_blockLen < 64) {
        _block[_blockLen++] = 0;
      }
      _compressFrom(_block, 0);
      _blockLen = 0;
    }
    while (_blockLen < 56) {
      _block[_blockLen++] = 0;
    }
    for (int i = 0; i < 8; i++) {
      _block[63 - i] = (bitLen >> (i * 8)) & 0xFF;
    }
    _compressFrom(_block, 0);
    for (int i = 0; i < 8; i++) {
      final x = _state[i];
      out[i * 4] = (x >> 24) & 0xFF;
      out[i * 4 + 1] = (x >> 16) & 0xFF;
      out[i * 4 + 2] = (x >> 8) & 0xFF;
      out[i * 4 + 3] = x & 0xFF;
    }
  }

  /// Copies the last digest to the caller, for the output check.
  @JSExport('read_sha256_finish_out')
  void readFinishOut(JSUint8Array outJs) {
    outJs.toDart.setRange(0, _digest.length, _digest);
  }

  /// sha256_reset, sha256_update and sha256_finish stage, run and read back
  /// in one call, for callers that pass their arrays along. Nothing times
  /// them.
  @JSExport('sha256_reset')
  void reset() {
    resetStaged();
  }

  @JSExport('sha256_update')
  void update(JSUint8Array dataJs, int len) {
    stageUpdate(dataJs, len);
    updateStaged(0, len);
  }

  @JSExport('sha256_finish')
  void finish(JSUint8Array outJs) {
    finishStaged();
    readFinishOut(outJs);
  }
}

void main() {
  dartKernels = createJSInteropWrapper(Sha256Kernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
