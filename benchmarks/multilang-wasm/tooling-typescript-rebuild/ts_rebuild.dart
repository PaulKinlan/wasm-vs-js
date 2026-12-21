// tooling-typescript-rebuild Dart WasmGC kernel — exact mirror of ts_rebuild.c.
//
// 1,000-module TypeScript incremental rebuild: reverse-dependency CSR graph +
// BFS invalidation (270 modules), byte-level lexing, type stripping, symbol
// arity validation, JS bundle emission, and FNV-1a digest (oracle 0x09e2b833).
//
// Results (u32 words written to caller-provided JSUint32Array):
//   [0] module_count (=1000)      [1] rebuilt_modules (=270)
//   [2] stripped_decls (=4857)    [3] exported_symbols (=810)
//   [4] bundle_bytes (=158841)    [5] bundle_hash (=0x09e2b833)

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxInput = 1572864;
const int _maxOutput = 524288;
const int _maxModules = 1024;
const int _maxEdges = 8192;
const int _maxTokens = 1024;
const int _symCap = 4096;
const int _symMask = 4095;
const int _u32 = 0xFFFFFFFF;

const int _tokIdent = 1;
const int _tokNumber = 2;
const int _tokString = 3;
const int _tokPunct = 4;

Uint8List _ascii(String s) {
  final out = Uint8List(s.length);
  for (var i = 0; i < s.length; i++) {
    out[i] = s.codeUnitAt(i);
  }
  return out;
}

final Uint8List _kwImport = _ascii('import');
final Uint8List _kwType = _ascii('type');
final Uint8List _kwInterface = _ascii('interface');
final Uint8List _kwExport = _ascii('export');
final Uint8List _kwFunction = _ascii('function');
final Uint8List _kwConst = _ascii('const');
final Uint8List _kwLet = _ascii('let');
final Uint8List _kwVar = _ascii('var');

bool _isWs(int b) => b == 32 || b == 9 || b == 10 || b == 13 || b == 12;

bool _isIdentStart(int b) =>
    (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || b == 95 || b == 36;

bool _isIdentCont(int b) => _isIdentStart(b) || (b >= 48 && b <= 57);

bool _isDigit(int b) => b >= 48 && b <= 57;

bool _isWordTok(int kind) => kind == _tokIdent || kind == _tokNumber;

@JSExport()
class TsRebuildKernels {
  final Uint8List _out = Uint8List(_maxOutput);

  final Uint32List _modImpStart = Uint32List(_maxModules);
  final Uint32List _modImpCount = Uint32List(_maxModules);
  final Uint32List _modImpIds = Uint32List(_maxEdges);
  final Uint32List _modSrcOff = Uint32List(_maxModules);
  final Uint32List _modSrcLen = Uint32List(_maxModules);

  final Uint32List _revDeg = Uint32List(_maxModules);
  final Uint32List _revHead = Uint32List(_maxModules + 1);
  final Uint32List _revCursor = Uint32List(_maxModules);
  final Uint32List _revEdges = Uint32List(_maxEdges);

  final Uint8List _visited = Uint8List(_maxModules);
  final Uint32List _queueBuf = Uint32List(_maxModules);

  final Uint32List _symHash = Uint32List(_symCap);
  final Uint16List _symArity = Uint16List(_symCap);
  final Uint8List _symKind = Uint8List(_symCap);
  final Uint8List _symUsed = Uint8List(_symCap);

  final Uint8List _tokKind = Uint8List(_maxTokens);
  final Uint32List _tokOff = Uint32List(_maxTokens);
  final Uint32List _tokLen = Uint32List(_maxTokens);
  final Uint8List _digits = Uint8List(10);

  Uint8List _inBuf = Uint8List(0);
  int _inputLen = 0;
  final Uint32List _results = Uint32List(6);
  int _outPos = 0;
  int _lastKind = 0;
  int _lastByte = 0;

  int _readLe32(int off) {
    return _inBuf[off] |
        (_inBuf[off + 1] << 8) |
        (_inBuf[off + 2] << 16) |
        (_inBuf[off + 3] << 24);
  }

  int _fnv1aSlice(int off, int len) {
    var h = 0x811c9dc5;
    for (var i = 0; i < len; i++) {
      h = ((h ^ _inBuf[off + i]) * 0x01000193) & _u32;
    }
    return h;
  }

  void _symInsert(int h, int arity, int kind) {
    var slot = h & _symMask;
    for (var step = 0; step < _symCap; step++) {
      if (_symUsed[slot] == 0 || _symHash[slot] == h) {
        _symUsed[slot] = 1;
        _symHash[slot] = h;
        _symArity[slot] = arity;
        _symKind[slot] = kind;
        return;
      }
      slot = (slot + 1) & _symMask;
    }
  }

  int _symLookup(int h) {
    var slot = h & _symMask;
    for (var step = 0; step < _symCap; step++) {
      if (_symUsed[slot] == 0) return -1;
      if (_symHash[slot] == h) return slot;
      slot = (slot + 1) & _symMask;
    }
    return -1;
  }

  void _emitByte(int b) {
    if (_outPos < _maxOutput) {
      _out[_outPos++] = b;
    }
  }

  void _emitBanner(int modId) {
    _emitByte(47);
    _emitByte(42);
    _emitByte(109);
    var dlen = 0;
    var v = modId;
    if (v == 0) {
      _digits[dlen++] = 48;
    } else {
      while (v > 0) {
        _digits[dlen++] = 48 + (v % 10);
        v ~/= 10;
      }
    }
    for (var i = dlen; i > 0; i--) {
      _emitByte(_digits[i - 1]);
    }
    _emitByte(42);
    _emitByte(47);
    _emitByte(10);
  }

  bool _tokEq(int ti, Uint8List kw) {
    final kwLen = kw.length;
    if (_tokKind[ti] != _tokIdent || _tokLen[ti] != kwLen) return false;
    final off = _tokOff[ti];
    for (var i = 0; i < kwLen; i++) {
      if (_inBuf[off + i] != kw[i]) return false;
    }
    return true;
  }

  bool _tokIsPunct(int ti, int ch) =>
      _tokKind[ti] == _tokPunct && _inBuf[_tokOff[ti]] == ch;

  int _skipTypeUntil(int startTi, int ntok, int mode) {
    var ti = startTi;
    var dParen = 0;
    var dBrace = 0;
    var dBrack = 0;
    var dAngle = 0;
    while (ti < ntok) {
      if (_tokKind[ti] == _tokPunct) {
        final c = _inBuf[_tokOff[ti]];
        if (dParen == 0 && dBrace == 0 && dBrack == 0 && dAngle == 0) {
          if (mode == 0 && (c == 44 || c == 41 || c == 61)) break;
          if (mode == 1 && (c == 123 || c == 59)) break;
          if (mode == 2 && (c == 61 || c == 59 || c == 44)) break;
          if (mode == 3 && c == 59) break;
        }
        if (c == 40) {
          dParen++;
        } else if (c == 41 && dParen > 0) {
          dParen--;
        } else if (c == 123) {
          dBrace++;
        } else if (c == 125 && dBrace > 0) {
          dBrace--;
        } else if (c == 91) {
          dBrack++;
        } else if (c == 93 && dBrack > 0) {
          dBrack--;
        } else if (c == 60) {
          dAngle++;
        } else if (c == 62 && dAngle > 0) {
          dAngle--;
        }
      }
      ti++;
    }
    return ti;
  }

  void _emitToken(int ti) {
    final k = _tokKind[ti];
    final off = _tokOff[ti];
    final len = _tokLen[ti];
    final firstB = _inBuf[off];
    if (_lastByte != 0) {
      if ((_isWordTok(_lastKind) && _isWordTok(k)) ||
          (_lastByte == 43 && firstB == 43) ||
          (_lastByte == 45 && firstB == 45)) {
        _emitByte(32);
      }
    }
    for (var p = 0; p < len; p++) {
      _emitByte(_inBuf[off + p]);
    }
    _lastKind = k;
    _lastByte = _inBuf[off + len - 1];
    if (k == _tokPunct && (firstB == 59 || firstB == 123 || firstB == 125)) {
      _emitByte(10);
      _lastKind = 0;
      _lastByte = 0;
    }
  }

  int _failZero(Uint32List results) {
    for (var i = 0; i < 6; i++) {
      results[i] = 0;
    }
    return 0;
  }

  @JSExport('stage_ts_rebuild')
  void stageTsRebuild(
    JSUint8Array inputJs,
    JSUint32Array resultsJs,
    int inputLen,
  ) {
    final src = inputJs.toDart;
    final n = src.length;
    _inBuf = Uint8List(n)..setRange(0, n, src);
    _inputLen = inputLen;
  }

  @JSExport('ts_rebuild_staged')
  int tsRebuildStaged() {
    final results = _results;
    final inputLen = _inputLen;
    _outPos = 0;

    if (inputLen < 8 || inputLen > _maxInput) return _failZero(results);

    final moduleCount = _readLe32(0);
    final editedId = _readLe32(4);
    if (moduleCount == 0 ||
        moduleCount > _maxModules ||
        editedId >= moduleCount) {
      return _failZero(results);
    }

    for (var m = 0; m < moduleCount; m++) {
      _revDeg[m] = 0;
      _visited[m] = 0;
    }

    var pos = 8;
    var totalEdges = 0;
    for (var m = 0; m < moduleCount; m++) {
      if (pos + 4 > inputLen) return _failZero(results);
      final impCount = _readLe32(pos);
      pos += 4;
      if (impCount > 16 ||
          pos + impCount * 4 + 8 > inputLen ||
          totalEdges + impCount > _maxEdges) {
        return _failZero(results);
      }
      _modImpStart[m] = totalEdges;
      _modImpCount[m] = impCount;
      for (var k = 0; k < impCount; k++) {
        final dep = _readLe32(pos);
        pos += 4;
        if (dep >= moduleCount) return _failZero(results);
        _modImpIds[totalEdges++] = dep;
        _revDeg[dep]++;
      }
      final srcOff = _readLe32(pos);
      pos += 4;
      final srcLen = _readLe32(pos);
      pos += 4;
      if (srcOff > inputLen || srcLen > inputLen - srcOff) {
        return _failZero(results);
      }
      _modSrcOff[m] = srcOff;
      _modSrcLen[m] = srcLen;
    }

    // Build CSR reverse-dependency adjacency graph
    var sum = 0;
    for (var m = 0; m < moduleCount; m++) {
      _revHead[m] = sum;
      _revCursor[m] = sum;
      sum += _revDeg[m];
    }
    _revHead[moduleCount] = sum;

    for (var m = 0; m < moduleCount; m++) {
      final start = _modImpStart[m];
      final cnt = _modImpCount[m];
      for (var k = 0; k < cnt; k++) {
        final dep = _modImpIds[start + k];
        _revEdges[_revCursor[dep]++] = m;
      }
    }

    // BFS from editedId
    var qHead = 0;
    var qTail = 0;
    _visited[editedId] = 1;
    _queueBuf[qTail++] = editedId;

    while (qHead < qTail) {
      final cur = _queueBuf[qHead++];
      final eStart = _revHead[cur];
      final eEnd = _revHead[cur + 1];
      for (var e = eStart; e < eEnd; e++) {
        final nxt = _revEdges[e];
        if (_visited[nxt] == 0) {
          _visited[nxt] = 1;
          _queueBuf[qTail++] = nxt;
        }
      }
    }
    final rebuiltModules = qTail;

    for (var i = 0; i < _symCap; i++) {
      _symUsed[i] = 0;
    }

    var strippedDecls = 0;
    var exportedSymbols = 0;
    var validationErrors = 0;

    for (var m = 0; m < moduleCount; m++) {
      if (_visited[m] == 0) continue;

      final start = _modSrcOff[m];
      final end = start + _modSrcLen[m];
      var ntok = 0;
      var i = start;

      while (i < end && ntok < _maxTokens) {
        final b = _inBuf[i];
        if (_isWs(b)) {
          i++;
        } else if (b == 47 && i + 1 < end && _inBuf[i + 1] == 47) {
          i += 2;
          while (i < end && _inBuf[i] != 10 && _inBuf[i] != 13) {
            i++;
          }
        } else if (b == 47 && i + 1 < end && _inBuf[i + 1] == 42) {
          i += 2;
          while (i + 1 < end && !(_inBuf[i] == 42 && _inBuf[i + 1] == 47)) {
            i++;
          }
          if (i + 1 < end) {
            i += 2;
          } else {
            i = end;
          }
        } else if (b == 34 || b == 39) {
          final q = b;
          final s0 = i++;
          while (i < end) {
            final c = _inBuf[i++];
            if (c == 92 && i < end) {
              i++;
            } else if (c == q) {
              break;
            }
          }
          _tokKind[ntok] = _tokString;
          _tokOff[ntok] = s0;
          _tokLen[ntok] = i - s0;
          ntok++;
        } else if (_isIdentStart(b)) {
          final s0 = i++;
          while (i < end && _isIdentCont(_inBuf[i])) {
            i++;
          }
          _tokKind[ntok] = _tokIdent;
          _tokOff[ntok] = s0;
          _tokLen[ntok] = i - s0;
          ntok++;
        } else if (_isDigit(b)) {
          final s0 = i++;
          while (i < end && (_isIdentCont(_inBuf[i]) || _inBuf[i] == 46)) {
            i++;
          }
          _tokKind[ntok] = _tokNumber;
          _tokOff[ntok] = s0;
          _tokLen[ntok] = i - s0;
          ntok++;
        } else {
          _tokKind[ntok] = _tokPunct;
          _tokOff[ntok] = i;
          _tokLen[ntok] = 1;
          ntok++;
          i++;
        }
      }

      _emitBanner(m);

      _lastKind = 0;
      _lastByte = 0;
      var braceDepth = 0;
      var ti = 0;

      while (ti < ntok) {
        // 1. import type ... ;
        if (braceDepth == 0 &&
            _tokEq(ti, _kwImport) &&
            ti + 1 < ntok &&
            _tokEq(ti + 1, _kwType)) {
          strippedDecls++;
          ti += 2;
          while (ti < ntok && !_tokIsPunct(ti, 59)) {
            ti++;
          }
          if (ti < ntok) ti++;
          continue;
        }

        // 2. [export] interface Name ... { ... }
        if (braceDepth == 0 &&
            (_tokEq(ti, _kwInterface) ||
                (_tokEq(ti, _kwExport) &&
                    ti + 1 < ntok &&
                    _tokEq(ti + 1, _kwInterface)))) {
          strippedDecls++;
          if (_tokEq(ti, _kwExport)) ti++;
          ti++;
          while (ti < ntok && !_tokIsPunct(ti, 123)) {
            ti++;
          }
          if (ti < ntok) {
            var depth = 1;
            ti++;
            while (ti < ntok && depth > 0) {
              if (_tokIsPunct(ti, 123)) {
                depth++;
              } else if (_tokIsPunct(ti, 125)) {
                depth--;
              }
              ti++;
            }
          }
          continue;
        }

        // 3. [export] type Name = ... ;
        if (braceDepth == 0 &&
            (_tokEq(ti, _kwType) ||
                (_tokEq(ti, _kwExport) &&
                    ti + 1 < ntok &&
                    _tokEq(ti + 1, _kwType)))) {
          strippedDecls++;
          if (_tokEq(ti, _kwExport)) ti++;
          ti++;
          ti = _skipTypeUntil(ti, ntok, 3);
          if (ti < ntok && _tokIsPunct(ti, 59)) ti++;
          continue;
        }

        // 4. [export] function name(params): RetType {
        if (_tokEq(ti, _kwFunction) ||
            (_tokEq(ti, _kwExport) &&
                ti + 1 < ntok &&
                _tokEq(ti + 1, _kwFunction))) {
          final isExport = _tokEq(ti, _kwExport);
          if (isExport) {
            exportedSymbols++;
            _emitToken(ti++);
          }
          _emitToken(ti++);
          var fnHash = 0;
          if (ti < ntok && _tokKind[ti] == _tokIdent) {
            fnHash = _fnv1aSlice(_tokOff[ti], _tokLen[ti]);
            _emitToken(ti++);
          } else {
            validationErrors++;
            continue;
          }
          if (ti < ntok && _tokIsPunct(ti, 40)) {
            _emitToken(ti++);
            var paramCount = 0;
            while (ti < ntok && !_tokIsPunct(ti, 41)) {
              if (_tokKind[ti] == _tokIdent) {
                paramCount++;
                _emitToken(ti++);
                if (ti < ntok && _tokIsPunct(ti, 63)) ti++;
                if (ti < ntok && _tokIsPunct(ti, 58)) {
                  strippedDecls++;
                  ti = _skipTypeUntil(ti + 1, ntok, 0);
                }
                if (ti < ntok && _tokIsPunct(ti, 61)) {
                  _emitToken(ti++);
                  var dp = 0;
                  while (ti < ntok) {
                    if (_tokKind[ti] == _tokPunct) {
                      final c = _inBuf[_tokOff[ti]];
                      if (dp == 0 && (c == 44 || c == 41)) break;
                      if (c == 40 || c == 123 || c == 91) {
                        dp++;
                      } else if ((c == 41 || c == 125 || c == 93) && dp > 0) {
                        dp--;
                      }
                    }
                    _emitToken(ti++);
                  }
                }
                if (ti < ntok && _tokIsPunct(ti, 44)) {
                  _emitToken(ti++);
                }
              } else {
                validationErrors++;
                _emitToken(ti++);
              }
            }
            if (ti < ntok && _tokIsPunct(ti, 41)) {
              _emitToken(ti++);
            } else {
              validationErrors++;
            }
            if (isExport) {
              _symInsert(fnHash, paramCount, 1);
            }
          }
          if (ti < ntok && _tokIsPunct(ti, 58)) {
            strippedDecls++;
            ti = _skipTypeUntil(ti + 1, ntok, 1);
          }
          continue;
        }

        // 5. [export] (const | let | var) ident [: Type] = ...
        final isVarDecl =
            _tokEq(ti, _kwConst) || _tokEq(ti, _kwLet) || _tokEq(ti, _kwVar);
        final isExportVar = _tokEq(ti, _kwExport) &&
            ti + 1 < ntok &&
            (_tokEq(ti + 1, _kwConst) ||
                _tokEq(ti + 1, _kwLet) ||
                _tokEq(ti + 1, _kwVar));
        if (isVarDecl || isExportVar) {
          if (isExportVar) {
            exportedSymbols++;
            _emitToken(ti++);
          }
          _emitToken(ti++);
          if (ti < ntok && _tokKind[ti] == _tokIdent) {
            if (isExportVar) {
              _symInsert(_fnv1aSlice(_tokOff[ti], _tokLen[ti]), 0, 2);
            }
            _emitToken(ti++);
            if (ti < ntok && _tokIsPunct(ti, 58)) {
              strippedDecls++;
              ti = _skipTypeUntil(ti + 1, ntok, 2);
            }
          }
          continue;
        }

        // 6. Validate call-site symbol arity against rebuilt export symbol table
        if (_tokKind[ti] == _tokIdent &&
            ti + 1 < ntok &&
            _tokIsPunct(ti + 1, 40) &&
            !(ti > 0 && _tokIsPunct(ti - 1, 46))) {
          final slot = _symLookup(_fnv1aSlice(_tokOff[ti], _tokLen[ti]));
          if (slot >= 0 && _symKind[slot] == 1) {
            var p = ti + 2;
            var argCount = 0;
            if (p < ntok && !_tokIsPunct(p, 41)) {
              argCount = 1;
              var dp = 0;
              while (p < ntok) {
                if (_tokKind[p] == _tokPunct) {
                  final c = _inBuf[_tokOff[p]];
                  if (dp == 0 && c == 41) break;
                  if (dp == 0 && c == 44) {
                    argCount++;
                  } else if (c == 40 || c == 123 || c == 91) {
                    dp++;
                  } else if ((c == 41 || c == 125 || c == 93) && dp > 0) {
                    dp--;
                  }
                }
                p++;
              }
            }
            if (argCount != _symArity[slot]) {
              validationErrors++;
            }
          }
        }

        if (_tokIsPunct(ti, 123)) {
          braceDepth++;
        } else if (_tokIsPunct(ti, 125) && braceDepth > 0) {
          braceDepth--;
        }

        _emitToken(ti++);
      }
    }

    if (validationErrors != 0) return _failZero(results);

    var bundleHash = 0x811c9dc5;
    for (var i = 0; i < _outPos; i++) {
      bundleHash = ((bundleHash ^ _out[i]) * 0x01000193) & _u32;
    }

    results[0] = moduleCount;
    results[1] = rebuiltModules;
    results[2] = strippedDecls;
    results[3] = exportedSymbols;
    results[4] = _outPos;
    results[5] = bundleHash;
    return _outPos;
  }

  @JSExport('ts_rebuild_out')
  int tsRebuildOut(int i) => _results[i];

  @JSExport('ts_rebuild')
  int tsRebuild(
    JSUint8Array inputJs,
    JSUint32Array resultsJs,
    int inputLen,
  ) {
    stageTsRebuild(inputJs, resultsJs, inputLen);
    final outPos = tsRebuildStaged();
    resultsJs.toDart.setRange(0, 6, _results);
    return outPos;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(TsRebuildKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
