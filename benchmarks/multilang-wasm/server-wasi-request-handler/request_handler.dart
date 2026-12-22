// server-wasi-request-handler Dart WasmGC kernel — exact mirror of
// request_handler.c.
//
// Byte-level JSON parsing, pure RFC 2104 HMAC-SHA-256 verification with fixed
// 32-byte key, 256-SKU inventory update (200/401/409), and canonical JSON
// response rendering folded into FNV-1a (oracle 0x919b1f4d).
//
// Results (u32 words written to caller-provided JSUint32Array):
//   [0] total_reqs (=2000)         [1] ok_count (=1108)
//   [2] auth_fail_count (=208)     [3] oos_count (=684)
//   [4] revenue_cents_lo (=11644885) [5] response_hash (=0x919b1f4d)

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxInputBytes = 262144;
const int _skuCount = 256;
const int _u32 = 0xFFFFFFFF;

final Uint8List _hmacKey = Uint8List.fromList([
  0x77, 0x61, 0x73, 0x6d, 0x2d, 0x76, 0x73, 0x2d,
  0x6a, 0x73, 0x2d, 0x62, 0x65, 0x6e, 0x63, 0x68,
  0x6d, 0x61, 0x72, 0x6b, 0x2d, 0x74, 0x65, 0x73,
  0x74, 0x2d, 0x6b, 0x65, 0x79, 0x2d, 0x33, 0x32,
]);

final Uint32List _sha256K = Uint32List.fromList([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

Uint8List _ascii(String s) {
  final out = Uint8List(s.length);
  for (var i = 0; i < s.length; i++) {
    out[i] = s.codeUnitAt(i);
  }
  return out;
}

final Uint8List _litId = _ascii('{"id":');
final Uint8List _lit401 = _ascii(',"status":401,"error":"unauthorized"}\n');
final Uint8List _lit200Sku = _ascii(',"status":200,"sku":');
final Uint8List _litQty = _ascii(',"qty":');
final Uint8List _litTotal = _ascii(',"total":');
final Uint8List _litStock = _ascii(',"stock":');
final Uint8List _lit409Sku = _ascii(',"status":409,"sku":');
final Uint8List _litOosStock = _ascii(',"error":"out_of_stock","stock":');

int _rotr32(int x, int n) => ((x >>> n) | (x << (32 - n))) & _u32;

@JSExport()
class RequestHandlerKernels {
  final Uint32List _invPrice = Uint32List(_skuCount);
  final Uint32List _invStock = Uint32List(_skuCount);
  final Uint32List _shaState = Uint32List(8);
  final Uint32List _shaW = Uint32List(64);
  final Uint8List _shaBlock = Uint8List(64);
  final Uint8List _pad = Uint8List(64);
  final Uint8List _inner = Uint8List(32);
  final Uint8List _sigBytes = Uint8List(32);
  final Uint8List _macOut = Uint8List(32);
  final Uint8List _msgBuf = Uint8List(64);
  final Uint8List _respBuf = Uint8List(128);
  final Uint32List _results = Uint32List(6);
  Uint8List _inputBuf = Uint8List(0);
  int _inputLen = 0;

  void _sha256Compress(Uint8List block) {
    final w = _shaW;
    for (var i = 0; i < 16; i++) {
      final j = i << 2;
      w[i] = ((block[j] << 24) |
              (block[j + 1] << 16) |
              (block[j + 2] << 8) |
              block[j + 3]) &
          _u32;
    }
    for (var i = 16; i < 64; i++) {
      final w15 = w[i - 15];
      final w2 = w[i - 2];
      final s0 = _rotr32(w15, 7) ^ _rotr32(w15, 18) ^ (w15 >>> 3);
      final s1 = _rotr32(w2, 17) ^ _rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & _u32;
    }

    var a = _shaState[0];
    var b = _shaState[1];
    var c = _shaState[2];
    var d = _shaState[3];
    var e = _shaState[4];
    var f = _shaState[5];
    var g = _shaState[6];
    var h = _shaState[7];

    for (var i = 0; i < 64; i++) {
      final s1 = _rotr32(e, 6) ^ _rotr32(e, 11) ^ _rotr32(e, 25);
      final ch = (e & f) ^ ((~e) & g);
      final temp1 = (h + s1 + ch + _sha256K[i] + w[i]) & _u32;
      final s0 = _rotr32(a, 2) ^ _rotr32(a, 13) ^ _rotr32(a, 22);
      final maj = (a & b) ^ (a & c) ^ (b & c);
      final temp2 = (s0 + maj) & _u32;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & _u32;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & _u32;
    }

    _shaState[0] = (_shaState[0] + a) & _u32;
    _shaState[1] = (_shaState[1] + b) & _u32;
    _shaState[2] = (_shaState[2] + c) & _u32;
    _shaState[3] = (_shaState[3] + d) & _u32;
    _shaState[4] = (_shaState[4] + e) & _u32;
    _shaState[5] = (_shaState[5] + f) & _u32;
    _shaState[6] = (_shaState[6] + g) & _u32;
    _shaState[7] = (_shaState[7] + h) & _u32;
  }

  void _sha256Reset() {
    _shaState[0] = 0x6a09e667;
    _shaState[1] = 0xbb67ae85;
    _shaState[2] = 0x3c6ef372;
    _shaState[3] = 0xa54ff53a;
    _shaState[4] = 0x510e527f;
    _shaState[5] = 0x9b05688c;
    _shaState[6] = 0x1f83d9ab;
    _shaState[7] = 0x5be0cd19;
  }

  void _sha256FinishShort(Uint8List data, int len, int totalBits, Uint8List out) {
    final block = _shaBlock;
    for (var i = 0; i < 64; i++) {
      block[i] = 0;
    }
    for (var i = 0; i < len; i++) {
      block[i] = data[i];
    }
    block[len] = 0x80;
    block[60] = (totalBits >>> 24) & 0xff;
    block[61] = (totalBits >>> 16) & 0xff;
    block[62] = (totalBits >>> 8) & 0xff;
    block[63] = totalBits & 0xff;
    _sha256Compress(block);
    for (var i = 0; i < 8; i++) {
      final v = _shaState[i];
      out[i * 4] = (v >>> 24) & 0xff;
      out[i * 4 + 1] = (v >>> 16) & 0xff;
      out[i * 4 + 2] = (v >>> 8) & 0xff;
      out[i * 4 + 3] = v & 0xff;
    }
  }

  void _hmacSha256(Uint8List msg, int msgLen, Uint8List out) {
    _sha256Reset();
    for (var i = 0; i < 32; i++) {
      _pad[i] = _hmacKey[i] ^ 0x36;
    }
    for (var i = 32; i < 64; i++) {
      _pad[i] = 0x36;
    }
    _sha256Compress(_pad);
    _sha256FinishShort(msg, msgLen, (64 + msgLen) * 8, _inner);

    _sha256Reset();
    for (var i = 0; i < 32; i++) {
      _pad[i] = _hmacKey[i] ^ 0x5c;
    }
    for (var i = 32; i < 64; i++) {
      _pad[i] = 0x5c;
    }
    _sha256Compress(_pad);
    _sha256FinishShort(_inner, 32, (64 + 32) * 8, out);
  }

  int _writeLit(Uint8List buf, int pos, Uint8List lit) {
    final len = lit.length;
    for (var i = 0; i < len; i++) {
      buf[pos++] = lit[i];
    }
    return pos;
  }

  int _writeUint(Uint8List buf, int pos, int val) {
    var v = val & _u32;
    if (v == 0) {
      buf[pos++] = 0x30;
      return pos;
    }
    final start = pos;
    while (v > 0) {
      final q = v ~/ 10;
      buf[pos++] = 0x30 + (v - q * 10);
      v = q;
    }
    var lo = start;
    var hi = pos - 1;
    while (lo < hi) {
      final tmp = buf[lo];
      buf[lo] = buf[hi];
      buf[hi] = tmp;
      lo++;
      hi--;
    }
    return pos;
  }

  int _hexVal(int b) {
    if (b >= 0x30 && b <= 0x39) return b - 0x30;
    if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
    if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
    return -1;
  }

  @JSExport('stage_request_handler')
  void stageRequestHandler(
    JSUint8Array inputJs,
    JSUint32Array resultsJs,
    int inputLen,
  ) {
    final src = inputJs.toDart;
    final n = src.length;
    _inputBuf = Uint8List(n)..setRange(0, n, src);
    _inputLen = inputLen;
  }

  @JSExport('request_handler_staged')
  int requestHandlerStaged() {
    final inputBuf = _inputBuf;
    var len = _inputLen;
    if (len > _maxInputBytes) len = _maxInputBytes;

    for (var sku = 0; sku < _skuCount; sku++) {
      _invPrice[sku] = 199 + ((sku * 37 + 13) % 50) * 100;
      _invStock[sku] = 8 + ((sku * 17 + 5) % 24);
    }

    var totalReqs = 0;
    var okCount = 0;
    var authFailCount = 0;
    var oosCount = 0;
    var revenueCentsLo = 0;
    var responseHash = 0x811c9dc5;

    var pos = 0;
    while (pos < len) {
      final lineStart = pos;
      while (pos < len && inputBuf[pos] != 0x0a) {
        pos++;
      }
      final lineEnd = pos;
      if (pos < len && inputBuf[pos] == 0x0a) pos++;

      var p = lineStart;
      while (p < lineEnd &&
          (inputBuf[p] == 0x20 || inputBuf[p] == 0x09 || inputBuf[p] == 0x0d)) {
        p++;
      }
      if (p >= lineEnd) continue;

      totalReqs++;

      var reqId = 0;
      var sku = 0;
      var qty = 0;
      var seenMask = 0;
      var sigValid = 0;
      var parseOk = 1;

      if (inputBuf[p] != 0x7b) {
        parseOk = 0;
      } else {
        p++;
        while (p < lineEnd) {
          while (p < lineEnd &&
              (inputBuf[p] == 0x20 ||
                  inputBuf[p] == 0x09 ||
                  inputBuf[p] == 0x0d)) {
            p++;
          }
          if (p < lineEnd && inputBuf[p] == 0x7d) {
            p++;
            break;
          }
          if (p >= lineEnd || inputBuf[p] != 0x22) {
            parseOk = 0;
            break;
          }
          p++;
          final kStart = p;
          while (p < lineEnd && inputBuf[p] != 0x22) {
            p++;
          }
          if (p >= lineEnd) {
            parseOk = 0;
            break;
          }
          final kLen = p - kStart;
          p++;

          while (p < lineEnd &&
              (inputBuf[p] == 0x20 ||
                  inputBuf[p] == 0x09 ||
                  inputBuf[p] == 0x0d)) {
            p++;
          }
          if (p >= lineEnd || inputBuf[p] != 0x3a) {
            parseOk = 0;
            break;
          }
          p++;
          while (p < lineEnd &&
              (inputBuf[p] == 0x20 ||
                  inputBuf[p] == 0x09 ||
                  inputBuf[p] == 0x0d)) {
            p++;
          }

          var keyKind = 0;
          if (kLen == 2 &&
              inputBuf[kStart] == 0x69 &&
              inputBuf[kStart + 1] == 0x64) {
            keyKind = 1;
          } else if (kLen == 3 &&
              inputBuf[kStart] == 0x73 &&
              inputBuf[kStart + 1] == 0x6b &&
              inputBuf[kStart + 2] == 0x75) {
            keyKind = 2;
          } else if (kLen == 3 &&
              inputBuf[kStart] == 0x71 &&
              inputBuf[kStart + 1] == 0x74 &&
              inputBuf[kStart + 2] == 0x79) {
            keyKind = 3;
          } else if (kLen == 3 &&
              inputBuf[kStart] == 0x73 &&
              inputBuf[kStart + 1] == 0x69 &&
              inputBuf[kStart + 2] == 0x67) {
            keyKind = 4;
          }

          if (keyKind >= 1 && keyKind <= 3) {
            if (p >= lineEnd || inputBuf[p] < 0x30 || inputBuf[p] > 0x39) {
              parseOk = 0;
              break;
            }
            var val = 0;
            while (p < lineEnd && inputBuf[p] >= 0x30 && inputBuf[p] <= 0x39) {
              val = (val * 10 + (inputBuf[p] - 0x30)) & _u32;
              p++;
            }
            if (keyKind == 1) {
              reqId = val;
              seenMask |= 1;
            } else if (keyKind == 2) {
              sku = val;
              seenMask |= 2;
            } else {
              qty = val;
              seenMask |= 4;
            }
          } else if (keyKind == 4) {
            if (p >= lineEnd || inputBuf[p] != 0x22) {
              parseOk = 0;
              break;
            }
            p++;
            final sStart = p;
            while (p < lineEnd && inputBuf[p] != 0x22) {
              p++;
            }
            if (p >= lineEnd) {
              parseOk = 0;
              break;
            }
            final sLen = p - sStart;
            p++;
            if (sLen == 64) {
              var okHex = 1;
              for (var i = 0; i < 32; i++) {
                final hi = _hexVal(inputBuf[sStart + (i << 1)]);
                final lo = _hexVal(inputBuf[sStart + (i << 1) + 1]);
                if (hi < 0 || lo < 0) {
                  okHex = 0;
                  break;
                }
                _sigBytes[i] = (hi << 4) | lo;
              }
              sigValid = okHex;
            } else {
              sigValid = 0;
            }
            seenMask |= 8;
          } else {
            if (p < lineEnd && inputBuf[p] == 0x22) {
              p++;
              while (p < lineEnd && inputBuf[p] != 0x22) {
                p++;
              }
              if (p < lineEnd) p++;
            } else {
              while (p < lineEnd &&
                  inputBuf[p] != 0x2c &&
                  inputBuf[p] != 0x7d) {
                p++;
              }
            }
          }

          while (p < lineEnd &&
              (inputBuf[p] == 0x20 ||
                  inputBuf[p] == 0x09 ||
                  inputBuf[p] == 0x0d)) {
            p++;
          }
          if (p < lineEnd && inputBuf[p] == 0x2c) {
            p++;
          } else if (p < lineEnd && inputBuf[p] == 0x7d) {
            p++;
            break;
          } else {
            parseOk = 0;
            break;
          }
        }
      }

      var authOk = 0;
      if (parseOk != 0 && seenMask == 15 && sigValid != 0) {
        var mlen = 0;
        mlen = _writeUint(_msgBuf, mlen, reqId);
        _msgBuf[mlen++] = 0x3a;
        mlen = _writeUint(_msgBuf, mlen, sku);
        _msgBuf[mlen++] = 0x3a;
        mlen = _writeUint(_msgBuf, mlen, qty);

        _hmacSha256(_msgBuf, mlen, _macOut);
        var diff = 0;
        for (var i = 0; i < 32; i++) {
          diff |= _macOut[i] ^ _sigBytes[i];
        }
        if (diff == 0) authOk = 1;
      }

      var rlen = 0;
      if (authOk == 0) {
        authFailCount++;
        rlen = _writeLit(_respBuf, rlen, _litId);
        rlen = _writeUint(_respBuf, rlen, reqId);
        rlen = _writeLit(_respBuf, rlen, _lit401);
      } else if (sku < _skuCount && qty > 0 && _invStock[sku] >= qty) {
        _invStock[sku] -= qty;
        final remaining = _invStock[sku];
        final total = (_invPrice[sku] * qty) & _u32;
        revenueCentsLo = (revenueCentsLo + total) & _u32;
        okCount++;
        rlen = _writeLit(_respBuf, rlen, _litId);
        rlen = _writeUint(_respBuf, rlen, reqId);
        rlen = _writeLit(_respBuf, rlen, _lit200Sku);
        rlen = _writeUint(_respBuf, rlen, sku);
        rlen = _writeLit(_respBuf, rlen, _litQty);
        rlen = _writeUint(_respBuf, rlen, qty);
        rlen = _writeLit(_respBuf, rlen, _litTotal);
        rlen = _writeUint(_respBuf, rlen, total);
        rlen = _writeLit(_respBuf, rlen, _litStock);
        rlen = _writeUint(_respBuf, rlen, remaining);
        _respBuf[rlen++] = 0x7d;
        _respBuf[rlen++] = 0x0a;
      } else {
        oosCount++;
        final remaining = sku < _skuCount ? _invStock[sku] : 0;
        rlen = _writeLit(_respBuf, rlen, _litId);
        rlen = _writeUint(_respBuf, rlen, reqId);
        rlen = _writeLit(_respBuf, rlen, _lit409Sku);
        rlen = _writeUint(_respBuf, rlen, sku);
        rlen = _writeLit(_respBuf, rlen, _litOosStock);
        rlen = _writeUint(_respBuf, rlen, remaining);
        _respBuf[rlen++] = 0x7d;
        _respBuf[rlen++] = 0x0a;
      }

      for (var i = 0; i < rlen; i++) {
        responseHash = ((responseHash ^ _respBuf[i]) * 0x01000193) & _u32;
      }
    }

    _results[0] = totalReqs;
    _results[1] = okCount;
    _results[2] = authFailCount;
    _results[3] = oosCount;
    _results[4] = revenueCentsLo;
    _results[5] = responseHash;
    return responseHash;
  }

  @JSExport('request_handler')
  int requestHandler(
    JSUint8Array inputJs,
    JSUint32Array resultsJs,
    int inputLen,
  ) {
    stageRequestHandler(inputJs, resultsJs, inputLen);
    final hash = requestHandlerStaged();
    resultsJs.toDart.setRange(0, 6, _results);
    return hash;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(RequestHandlerKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
