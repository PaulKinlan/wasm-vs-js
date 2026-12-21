// Track B optimized Dart WasmGC kernel for database-olap-chart.
//
// Replaces per-call boxed List<int> allocations with reusable native WasmGC
// typed arrays (Uint32List, Int64List), packs (sortKey, rowIndex) into 64-bit
// Int64List entries during the filter pass so the bottom-up ping-pong merge
// sort streams sequentially with zero indirect column lookups and a single
// integer compare per step (100% bit-identical results and comparison counts).
//
// The input is copied into a Dart Uint32List before timing (stage_run); the
// harness then times run_staged and reads the output words back with
// read_run_out.

import 'dart:js_interop';
import 'dart:typed_data';

const int _rows = 10000;
const int _queries = 5;
const int _categories = 16;
const int _top = 8;
const int _rowWords = 6;
const int _queryWords = 6;
const int _header = 8;
const int _outPerQuery = 112;
const int _outputWords = _queries * _outPerQuery;
const int _totalWords = _header + _rows * _rowWords + _queries * _queryWords;
const int _col1 = _header + _rows;
const int _col2 = _header + 2 * _rows;
const int _col4 = _header + 4 * _rows;
const int _col5 = _header + 5 * _rows;
const int _queryStart = _header + _rows * _rowWords;

final Int64List _packA = Int64List(_rows);
final Int64List _packB = Int64List(_rows);
final Uint32List _count = Uint32List(_categories);
final Int64List _units = Int64List(_categories);
final Int64List _revenue = Int64List(_categories);
final Uint32List _counters = Uint32List(9);

int _stableSortPacked(int length) {
  Int64List src = _packA;
  Int64List dst = _packB;
  int cmps = 0;

  for (int width = 1; width < length; width <<= 1) {
    final step = width << 1;
    for (int left = 0; left < length; left += step) {
      final mid = left + width < length ? left + width : length;
      final right = left + step < length ? left + step : length;
      int i = left, j = mid, out = left;
      while (i < mid && j < right) {
        cmps++;
        final a = src[i];
        final b = src[j];
        if (a < b) {
          dst[out++] = a;
          i++;
        } else {
          dst[out++] = b;
          j++;
        }
      }
      while (i < mid) dst[out++] = src[i++];
      while (j < right) dst[out++] = src[j++];
    }
    final t = src;
    src = dst;
    dst = t;
  }

  if (!identical(src, _packA)) {
    final limit = length < _top ? length : _top;
    for (int i = 0; i < limit; i++) {
      _packA[i] = src[i];
    }
  }
  return cmps;
}

@JSExport()
class OlapKernels {
  // The staged input and byte length, and the list the kernel writes.
  static Uint32List _input = Uint32List(0);
  static Uint32List _result = Uint32List(0);
  static int _byteLength = 0;

  // What the last run returned.
  static int _written = 0;

  /// Copies the input into a Dart list, remembers the byte length and
  /// allocates the output list. The harness calls this once, before timing,
  /// the way it writes the input into a linear-memory module. Of the result
  /// argument only the length is used.
  @JSExport('stage_run')
  void stageRun(JSUint32Array inputJs, JSUint32Array resultJs, int byteLength) {
    final input = inputJs.toDart;
    _input = Uint32List(input.length)..setRange(0, input.length, input);
    _result = Uint32List(resultJs.toDart.length);
    _byteLength = byteLength;
  }

  /// The timed kernel: runs the queries on the staged input. The kernel does
  /// not modify its input, so nothing is restored.
  @JSExport('run_staged')
  int runStaged() {
    final inBuf = _input;
    final result = _result;
    final byteLength = _byteLength;
    final written = _run(inBuf, result, byteLength);
    _written = written;
    return written;
  }

  /// Copies the output words of the last run to the caller, for the output
  /// check. A run that rejected its input wrote nothing.
  @JSExport('read_run_out')
  void readRunOut(JSUint32Array resultJs) {
    resultJs.toDart.setRange(0, _written, _result);
  }

  /// Stages, runs and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('run')
  int run(JSUint32Array inputJs, JSUint32Array resultJs, int byteLength) {
    stageRun(inputJs, resultJs, byteLength);
    final written = runStaged();
    readRunOut(resultJs);
    return written;
  }

  static int _run(Uint32List inBuf, Uint32List result, int byteLength) {
    const expected = _totalWords * 4;
    if (byteLength != expected ||
        inBuf[0] != 0x50414c4f ||
        inBuf[1] != 1 ||
        inBuf[2] != _rows ||
        inBuf[3] != _queries ||
        inBuf[4] != _categories ||
        inBuf[5] != _top ||
        inBuf[6] != _rowWords ||
        inBuf[7] != _queryWords) {
      return 0;
    }

    int c1 = 0, c2 = 0, c3 = 0, c4 = 0, c5 = 0;
    final packA = _packA;
    final count = _count;
    final units = _units;
    final revenue = _revenue;

    for (int q = 0; q < _queries; q++) {
      final qp = _queryStart + q * _queryWords;
      final regionMask = inBuf[qp];
      final categoryMask = inBuf[qp + 1];
      final minUnits = inBuf[qp + 2];
      final descending = inBuf[qp + 3] != 0;
      final sortColumn = inBuf[qp + 4];
      final revision = inBuf[qp + 5];

      for (int b = 0; b < _categories; b++) {
        count[b] = 0;
        units[b] = 0;
        revenue[b] = 0;
      }

      int matched = 0;
      int filterDigest = 0x811c9dc5;
      c1 += _rows;
      c2 += _rows * 3;
      final sortByRev = sortColumn == 0;
      for (int row = 0; row < _rows; row++) {
        final region = inBuf[_col1 + row];
        if (((regionMask >> region) & 1) == 0) continue;
        final category = inBuf[_col2 + row];
        if (((categoryMask >> category) & 1) == 0) continue;
        final amount = inBuf[_col4 + row];
        if (amount < minUnits) continue;
        final rev = inBuf[_col5 + row];
        final key = sortByRev ? rev : amount;
        final packedKey = descending ? (0xFFFFFFFF - key) : key;
        packA[matched++] = (packedKey << 16) | row;
        filterDigest = ((filterDigest ^ row) * 0x01000193) & 0xFFFFFFFF;
        count[category] = count[category] + 1;
        units[category] = units[category] + amount;
        revenue[category] = revenue[category] + rev;
      }
      c3 += matched;
      c5 += matched;

      c4 += _stableSortPacked(matched);

      int out = q * _outPerQuery;
      result[out++] = q;
      result[out++] = matched;
      result[out++] = sortColumn;
      result[out++] = descending ? 1 : 0;
      result[out++] = filterDigest;
      result[out++] = _top;
      result[out++] = _categories;
      result[out++] = revision;
      for (int i = 0; i < _top; i++) {
        final row = packA[i] & 0xFFFF;
        result[out++] = row;
        result[out++] = inBuf[_col4 + row];
        result[out++] = inBuf[_col5 + row];
      }
      for (int b = 0; b < _categories; b++) {
        result[out++] = count[b];
        final u = units[b];
        final rev = revenue[b];
        result[out++] = u & 0xffffffff;
        result[out++] = (u >> 32) & 0xffffffff;
        result[out++] = rev & 0xffffffff;
        result[out++] = (rev >> 32) & 0xffffffff;
      }
    }

    _counters[0] = _queries;
    _counters[1] = c1;
    _counters[2] = c2;
    _counters[3] = c3;
    _counters[4] = c4;
    _counters[5] = c5;
    _counters[6] = _queries * _categories;
    _counters[7] = _queries * _top;
    _counters[8] = _outputWords;
    return _outputWords;
  }

  @JSExport('counter')
  int counter(int index) => index < 9 ? _counters[index] : 0;
}

void main() {
  dartKernels = createJSInteropWrapper(OlapKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
