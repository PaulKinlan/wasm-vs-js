// database-olap-chart Dart WasmGC kernel — exact mirror of the C olap.c:
// u32/u64 OLAP aggregation. The input is copied into a Dart Uint32List before
// timing (stage_run), as the linear-memory variants run on a copy in their
// memory; the harness then times run_staged and reads the output words back
// with read_run_out. No f32 issues; Dart ints are 64-bit, so the u64
// units/revenue accumulation is native.

import 'dart:js_interop';
import 'dart:typed_data';

const ROWS = 10000, QUERIES = 5, CATEGORIES = 16, TOP = 8;
const ROW_WORDS = 6, QUERY_WORDS = 6, HEADER = 8;
const OUT_PER_QUERY = 112, OUTPUT_WORDS = QUERIES * OUT_PER_QUERY;

@JSExport()
class OlapKernels {
  final List<int> counters = List<int>.filled(9, 0);

  // The staged input and byte length, and the list the kernel writes.
  static Uint32List _input = Uint32List(0);
  static Uint32List _result = Uint32List(0);
  static int _byteLength = 0;

  // What the last run returned.
  static int _written = 0;

  // The helpers that take a list are static: dart2wasm compiles the element
  // accesses of a list passed to an instance method of this class as
  // indirect calls.
  static int _columnValue(Uint32List input, int column, int row) {
    return input[HEADER + column * ROWS + row];
  }

  static int _rowKey(Uint32List input, int row, int column) {
    return _columnValue(input, column == 0 ? 5 : 4, row);
  }

  static bool _before(
    Uint32List input,
    int left,
    int right,
    int column,
    bool descending,
  ) {
    final a = _rowKey(input, left, column);
    final b = _rowKey(input, right, column);
    if (a != b) return descending ? a > b : a < b;
    return left < right;
  }

  static void _stableSort(
    Uint32List input,
    List<int> indexes,
    List<int> temporary,
    List<int> counters,
    int length,
    int column,
    bool descending,
  ) {
    for (var width = 1; width < length; width *= 2) {
      for (var left = 0; left < length; left += width * 2) {
        final mid = left + width < length ? left + width : length;
        final right = left + width * 2 < length ? left + width * 2 : length;
        var i = left, j = mid, out = left;
        while (i < mid && j < right) {
          counters[4]++;
          if (_before(input, indexes[i], indexes[j], column, descending)) {
            temporary[out++] = indexes[i++];
          } else {
            temporary[out++] = indexes[j++];
          }
        }
        while (i < mid) temporary[out++] = indexes[i++];
        while (j < right) temporary[out++] = indexes[j++];
        for (var k = left; k < right; k++) indexes[k] = temporary[k];
      }
    }
  }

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
    final input = _input;
    final result = _result;
    final byteLength = _byteLength;
    final written = _run(input, result, counters, byteLength);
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

  static int _run(
    Uint32List input,
    Uint32List result,
    List<int> counters,
    int byteLength,
  ) {
    final expected = (HEADER + ROWS * ROW_WORDS + QUERIES * QUERY_WORDS) * 4;
    if (byteLength != expected ||
        input[0] != 0x50414c4f ||
        input[1] != 1 ||
        input[2] != ROWS ||
        input[3] != QUERIES ||
        input[4] != CATEGORIES ||
        input[5] != TOP ||
        input[6] != ROW_WORDS ||
        input[7] != QUERY_WORDS) {
      return 0;
    }
    for (var i = 0; i < 9; i++) {
      counters[i] = 0;
    }
    counters[0] = QUERIES;
    counters[6] = QUERIES * CATEGORIES;
    counters[7] = QUERIES * TOP;
    counters[8] = OUTPUT_WORDS;
    final indexes = List<int>.filled(ROWS, 0);
    final temporary = List<int>.filled(ROWS, 0);
    final queryStart = HEADER + ROWS * ROW_WORDS;
    for (var q = 0; q < QUERIES; q++) {
      final qp = queryStart + q * QUERY_WORDS;
      final regionMask = input[qp];
      final categoryMask = input[qp + 1];
      final minUnits = input[qp + 2];
      final descending = input[qp + 3] != 0;
      final sortColumn = input[qp + 4];
      final revision = input[qp + 5];
      final count = List<int>.filled(CATEGORIES, 0);
      final units = List<int>.filled(CATEGORIES, 0);
      final revenue = List<int>.filled(CATEGORIES, 0);
      var matched = 0;
      var filterDigest = 0x811c9dc5;
      for (var row = 0; row < ROWS; row++) {
        final region = _columnValue(input, 1, row);
        final category = _columnValue(input, 2, row);
        final amount = _columnValue(input, 4, row);
        counters[1]++;
        counters[2] += 3;
        if (((regionMask >> region) & 1) == 0 ||
            ((categoryMask >> category) & 1) == 0 ||
            amount < minUnits) {
          continue;
        }
        indexes[matched++] = row;
        counters[3]++;
        counters[5]++;
        filterDigest = (filterDigest ^ row) * 0x01000193;
        count[category]++;
        units[category] += amount;
        revenue[category] += _columnValue(input, 5, row);
      }
      _stableSort(
        input,
        indexes,
        temporary,
        counters,
        matched,
        sortColumn,
        descending,
      );
      var out = q * OUT_PER_QUERY;
      result[out++] = q;
      result[out++] = matched;
      result[out++] = sortColumn;
      result[out++] = descending ? 1 : 0;
      result[out++] = filterDigest;
      result[out++] = TOP;
      result[out++] = CATEGORIES;
      result[out++] = revision;
      for (var i = 0; i < TOP; i++) {
        final row = indexes[i];
        result[out++] = row;
        result[out++] = _columnValue(input, 4, row);
        result[out++] = _columnValue(input, 5, row);
      }
      for (var b = 0; b < CATEGORIES; b++) {
        result[out++] = count[b];
        result[out++] = units[b] & 0xffffffff;
        result[out++] = (units[b] >> 32) & 0xffffffff;
        result[out++] = revenue[b] & 0xffffffff;
        result[out++] = (revenue[b] >> 32) & 0xffffffff;
      }
    }
    return OUTPUT_WORDS;
  }

  @JSExport('counter')
  int counter(int index) => index < 9 ? counters[index] : 0;
}

void main() {
  dartKernels = createJSInteropWrapper(OlapKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
