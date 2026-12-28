// regex-automata-duel-demo Dart WasmGC kernel — exact mirror of
// regex_scan_kernel.c.
//
// Walks the 20 precompiled DFA tables embedded in the frozen 1,163,248-byte
// RXA1 fixture over the 1,048,576-byte BMP-only ASCII corpus, hashes every
// emitted (patternId, startCP, endCP) tuple into an FNV-1a stream, and writes
// the nine u32 result words. The fixture is copied into a Dart list before
// timing (stage_regex_scan), as the linear-memory variants have it in their
// memory; the result words are read back with read_regex_scan_out.
//
// Dart ints are 64-bit signed, so FNV-1a mixes are masked with `& 0xFFFFFFFF`
// and little-endian i16 DFA transitions are sign-extended explicitly.

import 'dart:js_interop';
import 'dart:typed_data';

const int _fixtureMagic = 0x31415852;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class RegexScanKernels {
  // The staged fixture, its length as the caller gave it, and the nine
  // result words the scan writes.
  static Uint8List _fixture = Uint8List(0);
  static int _fixtureLen = 0;
  static Uint32List _results = Uint32List(0);

  static int _fnv = 0;

  static int _readU32Le(Uint8List b, int off) =>
      (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) &
      _u32;

  static void _fnvMixU32(int v) {
    var h = _fnv;
    h = ((h ^ (v & 0xff)) * 0x01000193) & _u32;
    h = ((h ^ ((v >>> 8) & 0xff)) * 0x01000193) & _u32;
    h = ((h ^ ((v >>> 16) & 0xff)) * 0x01000193) & _u32;
    h = ((h ^ ((v >>> 24) & 0xff)) * 0x01000193) & _u32;
    _fnv = h;
  }

  static bool _isValidEnd(Uint8List b, int corpusOff, int corpusLen, int end) {
    if (end == corpusLen) return true;
    if (end == corpusLen - 1) {
      final c = b[corpusOff + end];
      if (c == 10 || c == 13) return true;
    }
    if (corpusLen >= 2 && end == corpusLen - 2) {
      if (b[corpusOff + end] == 13 && b[corpusOff + end + 1] == 10) {
        return true;
      }
    }
    return false;
  }

  /// Copies the fixture into a Dart list and allocates the result words. The
  /// harness calls this once, before timing, the way it writes the fixture
  /// into a linear-memory module. Of the results argument only the length is
  /// used.
  @JSExport('stage_regex_scan')
  void stageRegexScan(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    final n = fixtureLen < 0 ? 0 : fixtureLen;
    _fixture = Uint8List(n)..setRange(0, n, fixtureJs.toDart);
    _fixtureLen = fixtureLen;
    _results = Uint32List(resultsJs.toDart.length);
  }

  /// The timed kernel: scans the staged fixture. The scan does not modify
  /// the fixture, so nothing is restored.
  @JSExport('regex_scan_staged')
  int regexScanStaged() {
    final fixture = _fixture;
    final results = _results;
    final fixtureLen = _fixtureLen;
    return _regexScan(fixture, results, fixtureLen);
  }

  /// Copies the result words of the last run to the caller, for the output
  /// check.
  @JSExport('read_regex_scan_out')
  void readRegexScanOut(JSUint32Array resultsJs) {
    resultsJs.toDart.setRange(0, _results.length, _results);
  }

  /// Stages, scans and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('regex_scan')
  int regex_scan(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    stageRegexScan(fixtureJs, resultsJs, fixtureLen);
    final status = regexScanStaged();
    readRegexScanOut(resultsJs);
    return status;
  }

  static int _regexScan(Uint8List b, Uint32List results, int fixtureLen) {
    if (fixtureLen < 12) return -1;

    var off = 0;
    if (_readU32Le(b, off) != _fixtureMagic) return -2;
    off += 4;
    final corpusLen = _readU32Le(b, off);
    off += 4;
    if (corpusLen > fixtureLen - off) return -3;
    final corpusOff = off;
    off += corpusLen;
    off = (off + 7) & ~7;
    final patternCount = _readU32Le(b, off);
    off += 4;

    var matchesFound = 0;
    var capturesExtracted = 0;
    var boundaryCrossings = 0;
    _fnv = 0x811c9dc5;

    for (var p = 0; p < patternCount; p++) {
      if (off + 12 > fixtureLen) return -4;
      final stateCount = _readU32Le(b, off);
      off += 4;
      final anchorStart = b[off] != 0;
      final anchorEnd = b[off + 1] != 0;
      final captureGroups = b[off + 2];
      off += 4;
      final patternId = _readU32Le(b, off);
      off += 4;
      off = (off + 1) & ~1;
      final tableOff = off;
      final tableBytes = stateCount * 128 * 2;
      if (tableBytes > fixtureLen - off) return -5;
      off += tableBytes;
      final acceptOff = off;
      if (stateCount > fixtureLen - off) return -6;
      off += stateCount;
      final commitOff = off;
      final commitBytes = stateCount * 128;
      if (commitBytes > fixtureLen - off) return -7;
      off += commitBytes;
      off = (off + 7) & ~7;

      boundaryCrossings++;
      var patternMatches = 0;
      var search = 0;
      while (search <= corpusLen) {
        if (anchorStart && search > 0) break;
        var cursor = search;
        var state = 0;
        var best = -1;
        if (b[acceptOff + state] != 0) {
          if (!anchorEnd || _isValidEnd(b, corpusOff, corpusLen, cursor)) {
            best = cursor;
          }
        }
        while (cursor < corpusLen) {
          final code = b[corpusOff + cursor];
          if (code >= 128) break;
          final cell = (state << 7) + code;
          if (best == cursor && b[commitOff + cell] != 0) {
            break;
          }
          final tPos = tableOff + (cell << 1);
          final raw = b[tPos] | (b[tPos + 1] << 8);
          if (raw >= 32768) break; // signed i16 < 0
          state = raw;
          cursor++;
          if (b[acceptOff + state] != 0) {
            if (!anchorEnd || _isValidEnd(b, corpusOff, corpusLen, cursor)) {
              best = cursor;
            }
          }
        }
        if (best >= search) {
          _fnvMixU32(patternId);
          _fnvMixU32(search);
          _fnvMixU32(best);
          matchesFound++;
          patternMatches++;
          if (best > search) {
            search = best;
          } else {
            search++;
          }
        } else {
          if (anchorStart) break;
          search++;
        }
      }
      capturesExtracted += patternMatches * captureGroups;
    }

    results[0] = matchesFound;
    results[1] = patternCount;
    results[2] = (corpusLen * patternCount) & _u32;
    results[3] = capturesExtracted;
    results[4] = boundaryCrossings;
    results[5] = fixtureLen;
    results[6] = corpusLen;
    results[7] = _fnv;
    results[8] = 0;
    return 0;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(RegexScanKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
