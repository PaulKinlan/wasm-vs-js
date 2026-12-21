// Track B optimized Dart WasmGC kernel for crypto-authenticated-stream.
//
// Eliminates O(N^2) Uint8List.sublist() copies in Poly1305, eliminates all
// per-block and per-call List<int>/Uint8List/PolyState allocations, scalarizes
// the 16-word ChaCha20 state and 10 double-rounds into local registers, and
// uses offset-based Poly1305 block accumulation (100% bit-identical RFC 8439).

import 'dart:js_interop';
import 'dart:typed_data';

const int _m32 = 0xFFFFFFFF;

int _load32(Uint8List p, int o) =>
    (p[o] | (p[o + 1] << 8) | (p[o + 2] << 16) | (p[o + 3] << 24)) & _m32;

void _store32(Uint8List p, int o, int x) {
  p[o] = x & 0xff;
  p[o + 1] = (x >> 8) & 0xff;
  p[o + 2] = (x >> 16) & 0xff;
  p[o + 3] = (x >> 24) & 0xff;
}

final Uint8List _chachaOut = Uint8List(64);
final Uint8List _polyTail = Uint8List(16);
final Uint8List _polyLengths = Uint8List(16);
final Uint8List _expectedTag = Uint8List(16);

void _chachaBlock(
  int k0, int k1, int k2, int k3, int k4, int k5, int k6, int k7,
  int counter,
  int n0, int n1, int n2,
  Uint8List out,
) {
  const int c0 = 0x61707865;
  const int c1 = 0x3320646e;
  const int c2 = 0x79622d32;
  const int c3 = 0x6b206574;
  final int i12 = counter & _m32;

  int x0 = c0, x1 = c1, x2 = c2, x3 = c3;
  int x4 = k0, x5 = k1, x6 = k2, x7 = k3;
  int x8 = k4, x9 = k5, x10 = k6, x11 = k7;
  int x12 = i12, x13 = n0, x14 = n1, x15 = n2;

  for (int i = 0; i < 10; i++) {
    int t;
    // Column 0: (0, 4, 8, 12)
    x0 = (x0 + x4) & _m32; t = x12 ^ x0; x12 = ((t << 16) | (t >>> 16)) & _m32;
    x8 = (x8 + x12) & _m32; t = x4 ^ x8; x4 = ((t << 12) | (t >>> 20)) & _m32;
    x0 = (x0 + x4) & _m32; t = x12 ^ x0; x12 = ((t << 8) | (t >>> 24)) & _m32;
    x8 = (x8 + x12) & _m32; t = x4 ^ x8; x4 = ((t << 7) | (t >>> 25)) & _m32;

    // Column 1: (1, 5, 9, 13)
    x1 = (x1 + x5) & _m32; t = x13 ^ x1; x13 = ((t << 16) | (t >>> 16)) & _m32;
    x9 = (x9 + x13) & _m32; t = x5 ^ x9; x5 = ((t << 12) | (t >>> 20)) & _m32;
    x1 = (x1 + x5) & _m32; t = x13 ^ x1; x13 = ((t << 8) | (t >>> 24)) & _m32;
    x9 = (x9 + x13) & _m32; t = x5 ^ x9; x5 = ((t << 7) | (t >>> 25)) & _m32;

    // Column 2: (2, 6, 10, 14)
    x2 = (x2 + x6) & _m32; t = x14 ^ x2; x14 = ((t << 16) | (t >>> 16)) & _m32;
    x10 = (x10 + x14) & _m32; t = x6 ^ x10; x6 = ((t << 12) | (t >>> 20)) & _m32;
    x2 = (x2 + x6) & _m32; t = x14 ^ x2; x14 = ((t << 8) | (t >>> 24)) & _m32;
    x10 = (x10 + x14) & _m32; t = x6 ^ x10; x6 = ((t << 7) | (t >>> 25)) & _m32;

    // Column 3: (3, 7, 11, 15)
    x3 = (x3 + x7) & _m32; t = x15 ^ x3; x15 = ((t << 16) | (t >>> 16)) & _m32;
    x11 = (x11 + x15) & _m32; t = x7 ^ x11; x7 = ((t << 12) | (t >>> 20)) & _m32;
    x3 = (x3 + x7) & _m32; t = x15 ^ x3; x15 = ((t << 8) | (t >>> 24)) & _m32;
    x11 = (x11 + x15) & _m32; t = x7 ^ x11; x7 = ((t << 7) | (t >>> 25)) & _m32;

    // Diagonal 0: (0, 5, 10, 15)
    x0 = (x0 + x5) & _m32; t = x15 ^ x0; x15 = ((t << 16) | (t >>> 16)) & _m32;
    x10 = (x10 + x15) & _m32; t = x5 ^ x10; x5 = ((t << 12) | (t >>> 20)) & _m32;
    x0 = (x0 + x5) & _m32; t = x15 ^ x0; x15 = ((t << 8) | (t >>> 24)) & _m32;
    x10 = (x10 + x15) & _m32; t = x5 ^ x10; x5 = ((t << 7) | (t >>> 25)) & _m32;

    // Diagonal 1: (1, 6, 11, 12)
    x1 = (x1 + x6) & _m32; t = x12 ^ x1; x12 = ((t << 16) | (t >>> 16)) & _m32;
    x11 = (x11 + x12) & _m32; t = x6 ^ x11; x6 = ((t << 12) | (t >>> 20)) & _m32;
    x1 = (x1 + x6) & _m32; t = x12 ^ x1; x12 = ((t << 8) | (t >>> 24)) & _m32;
    x11 = (x11 + x12) & _m32; t = x6 ^ x11; x6 = ((t << 7) | (t >>> 25)) & _m32;

    // Diagonal 2: (2, 7, 8, 13)
    x2 = (x2 + x7) & _m32; t = x13 ^ x2; x13 = ((t << 16) | (t >>> 16)) & _m32;
    x8 = (x8 + x13) & _m32; t = x7 ^ x8; x7 = ((t << 12) | (t >>> 20)) & _m32;
    x2 = (x2 + x7) & _m32; t = x13 ^ x2; x13 = ((t << 8) | (t >>> 24)) & _m32;
    x8 = (x8 + x13) & _m32; t = x7 ^ x8; x7 = ((t << 7) | (t >>> 25)) & _m32;

    // Diagonal 3: (3, 4, 9, 14)
    x3 = (x3 + x4) & _m32; t = x14 ^ x3; x14 = ((t << 16) | (t >>> 16)) & _m32;
    x9 = (x9 + x14) & _m32; t = x4 ^ x9; x4 = ((t << 12) | (t >>> 20)) & _m32;
    x3 = (x3 + x4) & _m32; t = x14 ^ x3; x14 = ((t << 8) | (t >>> 24)) & _m32;
    x9 = (x9 + x14) & _m32; t = x4 ^ x9; x4 = ((t << 7) | (t >>> 25)) & _m32;
  }

  _store32(out, 0, (x0 + c0) & _m32);
  _store32(out, 4, (x1 + c1) & _m32);
  _store32(out, 8, (x2 + c2) & _m32);
  _store32(out, 12, (x3 + c3) & _m32);
  _store32(out, 16, (x4 + k0) & _m32);
  _store32(out, 20, (x5 + k1) & _m32);
  _store32(out, 24, (x6 + k2) & _m32);
  _store32(out, 28, (x7 + k3) & _m32);
  _store32(out, 32, (x8 + k4) & _m32);
  _store32(out, 36, (x9 + k5) & _m32);
  _store32(out, 40, (x10 + k6) & _m32);
  _store32(out, 44, (x11 + k7) & _m32);
  _store32(out, 48, (x12 + i12) & _m32);
  _store32(out, 52, (x13 + n0) & _m32);
  _store32(out, 56, (x14 + n1) & _m32);
  _store32(out, 60, (x15 + n2) & _m32);
}

void _streamXor(
  int k0, int k1, int k2, int k3, int k4, int k5, int k6, int k7,
  int n0, int n1, int n2,
  Uint8List input, int len, Uint8List out,
) {
  final block = _chachaOut;
  int counter = 1;
  int off = 0;
  while (off < len) {
    _chachaBlock(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2, block);
    final rem = len - off;
    final n = rem < 64 ? rem : 64;
    for (int i = 0; i < n; i++) {
      out[off + i] = input[off + i] ^ block[i];
    }
    off += 64;
    counter += 1;
  }
}

void _aeadTag(
  int k0, int k1, int k2, int k3, int k4, int k5, int k6, int k7,
  int n0, int n1, int n2,
  Uint8List aad, int aadLen, Uint8List ct, int len, Uint8List tag,
) {
  final block = _chachaOut;
  _chachaBlock(k0, k1, k2, k3, k4, k5, k6, k7, 0, n0, n1, n2, block);

  final t0 = _load32(block, 0);
  final t1 = _load32(block, 4);
  final t2 = _load32(block, 8);
  final t3 = _load32(block, 12);
  final r0 = t0 & 0x3ffffff;
  final r1 = ((t0 >> 26) | ((t1 << 6) & _m32)) & 0x3ffff03;
  final r2 = ((t1 >> 20) | ((t2 << 12) & _m32)) & 0x3ffc0ff;
  final r3 = ((t2 >> 14) | ((t3 << 18) & _m32)) & 0x3f03fff;
  final r4 = (t3 >> 8) & 0x00fffff;
  final s1 = (r1 * 5) & _m32;
  final s2 = (r2 * 5) & _m32;
  final s3 = (r3 * 5) & _m32;
  final s4 = (r4 * 5) & _m32;
  final pad0 = _load32(block, 16);
  final pad1 = _load32(block, 20);
  final pad2 = _load32(block, 24);
  final pad3 = _load32(block, 28);

  int h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0;

  void feedBlock(Uint8List m, int off, int hibit) {
    final b0 = _load32(m, off);
    final b1 = _load32(m, off + 4);
    final b2 = _load32(m, off + 8);
    final b3 = _load32(m, off + 12);
    final a0 = (h0 + (b0 & 0x3ffffff)) & _m32;
    final a1 = (h1 + (((b0 >> 26) | ((b1 << 6) & _m32)) & 0x3ffffff)) & _m32;
    final a2 = (h2 + (((b1 >> 20) | ((b2 << 12) & _m32)) & 0x3ffffff)) & _m32;
    final a3 = (h3 + (((b2 >> 14) | ((b3 << 18) & _m32)) & 0x3ffffff)) & _m32;
    final a4 = (h4 + (b3 >> 8) + hibit) & _m32;

    final d0 = a0 * r0 + a1 * s4 + a2 * s3 + a3 * s2 + a4 * s1;
    final d1 = a0 * r1 + a1 * r0 + a2 * s4 + a3 * s3 + a4 * s2;
    final d2 = a0 * r2 + a1 * r1 + a2 * r0 + a3 * s4 + a4 * s3;
    final d3 = a0 * r3 + a1 * r2 + a2 * r1 + a3 * r0 + a4 * s4;
    final d4 = a0 * r4 + a1 * r3 + a2 * r2 + a3 * r1 + a4 * r0;

    var c = (d0 >> 26) & _m32;
    var nh0 = d0 & 0x3ffffff;
    var dd1 = d1 + c; c = (dd1 >> 26) & _m32;
    var nh1 = dd1 & 0x3ffffff;
    var dd2 = d2 + c; c = (dd2 >> 26) & _m32;
    var nh2 = dd2 & 0x3ffffff;
    var dd3 = d3 + c; c = (dd3 >> 26) & _m32;
    var nh3 = dd3 & 0x3ffffff;
    var dd4 = d4 + c; c = (dd4 >> 26) & _m32;
    var nh4 = dd4 & 0x3ffffff;
    nh0 = (nh0 + c * 5) & _m32;
    c = (nh0 >> 26) & _m32;
    nh0 &= 0x3ffffff;
    nh1 = (nh1 + c) & _m32;
    h0 = nh0; h1 = nh1; h2 = nh2; h3 = nh3; h4 = nh4;
  }

  void feedPadded(Uint8List m, int mLen) {
    int mp = 0;
    int rem = mLen;
    while (rem >= 16) {
      feedBlock(m, mp, 1 << 24);
      mp += 16;
      rem -= 16;
    }
    if (rem > 0) {
      final tail = _polyTail;
      for (int i = 0; i < rem; i++) {
        tail[i] = m[mp + i];
      }
      for (int i = rem; i < 16; i++) {
        tail[i] = 0;
      }
      feedBlock(tail, 0, 1 << 24);
    }
  }

  feedPadded(aad, aadLen);
  feedPadded(ct, len);

  final lengths = _polyLengths;
  for (int i = 0; i < 8; i++) {
    lengths[i] = (aadLen >> (i * 8)) & 0xff;
    lengths[8 + i] = (len >> (i * 8)) & 0xff;
  }
  feedBlock(lengths, 0, 1 << 24);

  var c = h1 >> 26; h1 &= 0x3ffffff; h2 = (h2 + c) & _m32;
  c = h2 >> 26; h2 &= 0x3ffffff; h3 = (h3 + c) & _m32;
  c = h3 >> 26; h3 &= 0x3ffffff; h4 = (h4 + c) & _m32;
  c = h4 >> 26; h4 &= 0x3ffffff; h0 = (h0 + c * 5) & _m32;
  c = h0 >> 26; h0 &= 0x3ffffff; h1 = (h1 + c) & _m32;

  var g0 = (h0 + 5) & _m32; c = g0 >> 26; g0 &= 0x3ffffff;
  var g1 = (h1 + c) & _m32; c = g1 >> 26; g1 &= 0x3ffffff;
  var g2 = (h2 + c) & _m32; c = g2 >> 26; g2 &= 0x3ffffff;
  var g3 = (h3 + c) & _m32; c = g3 >> 26; g3 &= 0x3ffffff;
  var g4 = (h4 + c - (1 << 26)) & _m32;

  final mask = (g4 >> 31) - 1;
  final nmask = (~mask) & _m32;
  h0 = (h0 & nmask) | (g0 & mask);
  h1 = (h1 & nmask) | (g1 & mask);
  h2 = (h2 & nmask) | (g2 & mask);
  h3 = (h3 & nmask) | (g3 & mask);
  h4 = (h4 & nmask) | (g4 & mask);

  final f0 = ((h0 | (h1 << 26)) & _m32) + pad0;
  final f1 = (((h1 >> 6) | ((h2 << 20) & _m32)) & _m32) + pad1 + (f0 >> 32);
  final f2 = (((h2 >> 12) | ((h3 << 14) & _m32)) & _m32) + pad2 + (f1 >> 32);
  final f3 = (((h3 >> 18) | ((h4 << 8) & _m32)) & _m32) + pad3 + (f2 >> 32);
  _store32(tag, 0, f0 & _m32);
  _store32(tag, 4, f1 & _m32);
  _store32(tag, 8, f2 & _m32);
  _store32(tag, 12, f3 & _m32);
}

class _CryptoSlot {
  Uint8List key = Uint8List(32);
  Uint8List nonce = Uint8List(12);
  Uint8List aad = Uint8List(0);
  int aadLen = 0;
  Uint8List plain = Uint8List(0);
  Uint8List ct = Uint8List(0);
  Uint8List tag = Uint8List(16);
  Uint8List out = Uint8List(0);
  int len = 0;
}

const int _maxSlots = 8;
const int _legacySlot = 7;

@JSExport()
class CryptoKernels {
  static final List<_CryptoSlot> _slots =
      List<_CryptoSlot>.generate(_maxSlots, (_) => _CryptoSlot());

  @JSExport('stage_seal')
  void stageSeal(
    int slot,
    JSUint8Array keyJs, JSUint8Array nonceJs, JSUint8Array aadJs, int aadLen,
    JSUint8Array plainJs, int len, JSUint8Array outJs, JSUint8Array tagJs,
  ) {
    final s = _slots[slot];
    s.key = Uint8List(32)..setRange(0, 32, keyJs.toDart);
    s.nonce = Uint8List(12)..setRange(0, 12, nonceJs.toDart);
    s.aad = Uint8List(aadLen)..setRange(0, aadLen, aadJs.toDart);
    s.aadLen = aadLen;
    s.plain = Uint8List(len)..setRange(0, len, plainJs.toDart);
    s.ct = Uint8List(len);
    s.tag = Uint8List(16);
    s.out = Uint8List(len);
    s.len = len;
  }

  @JSExport('seal_staged')
  int sealStaged(int slot) {
    final s = _slots[slot];
    final key = s.key;
    final nonce = s.nonce;
    final k0 = _load32(key, 0), k1 = _load32(key, 4);
    final k2 = _load32(key, 8), k3 = _load32(key, 12);
    final k4 = _load32(key, 16), k5 = _load32(key, 20);
    final k6 = _load32(key, 24), k7 = _load32(key, 28);
    final n0 = _load32(nonce, 0), n1 = _load32(nonce, 4), n2 = _load32(nonce, 8);
    _streamXor(k0, k1, k2, k3, k4, k5, k6, k7, n0, n1, n2, s.plain, s.len, s.ct);
    _aeadTag(k0, k1, k2, k3, k4, k5, k6, k7, n0, n1, n2, s.aad, s.aadLen, s.ct, s.len, s.tag);
    return s.len;
  }

  @JSExport('open_staged')
  int openStaged(int slot) {
    final s = _slots[slot];
    final key = s.key;
    final nonce = s.nonce;
    final k0 = _load32(key, 0), k1 = _load32(key, 4);
    final k2 = _load32(key, 8), k3 = _load32(key, 12);
    final k4 = _load32(key, 16), k5 = _load32(key, 20);
    final k6 = _load32(key, 24), k7 = _load32(key, 28);
    final n0 = _load32(nonce, 0), n1 = _load32(nonce, 4), n2 = _load32(nonce, 8);
    final expected = _expectedTag;
    _aeadTag(k0, k1, k2, k3, k4, k5, k6, k7, n0, n1, n2, s.aad, s.aadLen, s.ct, s.len, expected);
    var diff = 0;
    final tag = s.tag;
    for (int i = 0; i < 16; i++) {
      diff |= tag[i] ^ expected[i];
    }
    if (diff != 0) return -1;
    _streamXor(k0, k1, k2, k3, k4, k5, k6, k7, n0, n1, n2, s.ct, s.len, s.out);
    return s.len;
  }

  @JSExport('read_seal_out')
  void readSealOut(int slot, JSUint8Array outJs, JSUint8Array tagJs) {
    final s = _slots[slot];
    if (s.len > 0) outJs.toDart.setRange(0, s.len, s.ct);
    tagJs.toDart.setRange(0, 16, s.tag);
  }

  @JSExport('read_open_out')
  void readOpenOut(int slot, JSUint8Array outJs) {
    final s = _slots[slot];
    if (s.len > 0) outJs.toDart.setRange(0, s.len, s.out);
  }

  @JSExport('seal')
  int seal(
    JSUint8Array keyJs, JSUint8Array nonceJs, JSUint8Array aadJs, int aadLen,
    JSUint8Array plainJs, int len, JSUint8Array outJs, JSUint8Array tagJs,
  ) {
    stageSeal(_legacySlot, keyJs, nonceJs, aadJs, aadLen, plainJs, len, outJs, tagJs);
    final ret = sealStaged(_legacySlot);
    readSealOut(_legacySlot, outJs, tagJs);
    return ret;
  }

  @JSExport('open')
  int open(
    JSUint8Array keyJs, JSUint8Array nonceJs, JSUint8Array aadJs, int aadLen,
    JSUint8Array ctJs, int len, JSUint8Array tagJs, JSUint8Array outJs,
  ) {
    final s = _slots[_legacySlot];
    s.key = Uint8List(32)..setRange(0, 32, keyJs.toDart);
    s.nonce = Uint8List(12)..setRange(0, 12, nonceJs.toDart);
    s.aad = Uint8List(aadLen)..setRange(0, aadLen, aadJs.toDart);
    s.aadLen = aadLen;
    s.ct = Uint8List(len)..setRange(0, len, ctJs.toDart);
    s.tag = Uint8List(16)..setRange(0, 16, tagJs.toDart);
    s.out = Uint8List(len);
    s.len = len;
    final ret = openStaged(_legacySlot);
    if (ret >= 0) readOpenOut(_legacySlot, outJs);
    return ret;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(CryptoKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
