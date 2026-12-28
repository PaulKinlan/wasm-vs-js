// dom-table-sort-filter-pagination Dart WasmGC kernel — exact mirror of
// table_sort_kernel.c.
//
// Generates the frozen 120-action trace from seed 0x31415926 over 5,000 rows,
// executes stable merge sorts (JS string-order ranks for name/category/status),
// category filters, pagination, and cell edits, writes [filteredCount,
// totalSorts, totalFilters, pageSliceCount, pageScoreSum] into `resultsJs`,
// and returns pageScoreSum (oracle: 1000, 44, 40, 50, 24888).

import 'dart:js_interop';
import 'dart:typed_data';

const int _rows = 5000;
const int _page = 50;
const int _actions = 120;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class TableSortKernels {
  final Int32List _scores = Int32List(_rows);
  final Int32List _filt = Int32List(_rows);
  final Int32List _mergeTmp = Int32List(_rows);
  final Uint8List _sa = Uint8List(8);
  final Uint8List _sb = Uint8List(8);
  final Uint32List _results = Uint32List(5);

  int _seed = 0;

  double _randNext() {
    _seed = (_seed ^ ((_seed << 13) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed.toSigned(32) >> 17) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed << 5) & _u32)) & _u32;
    return _seed / 4294967296.0;
  }

  int _catRank(int c) {
    if (c == 0) return 0; // alpha
    if (c == 1) return 1; // beta
    if (c == 2) return 4; // gamma
    if (c == 3) return 2; // delta
    return 3; // epsilon
  }

  int _statRank(int s) {
    if (s == 0) return 0; // active
    if (s == 1) return 2; // pending
    return 1; // archived
  }

  int _cmpName(int a, int b) {
    var na = 0;
    var nb = 0;
    var x = a;
    do {
      _sa[na++] = 0x30 + (x % 10);
      x ~/= 10;
    } while (x != 0);
    x = b;
    do {
      _sb[nb++] = 0x30 + (x % 10);
      x ~/= 10;
    } while (x != 0);
    var i = 0;
    while (i < na && i < nb) {
      final ca = _sa[na - 1 - i];
      final cb = _sb[nb - 1 - i];
      if (ca != cb) return ca < cb ? -1 : 1;
      i++;
    }
    if (na != nb) return na < nb ? -1 : 1;
    return 0;
  }

  int _cmpRow(int aId, int bId, int col, int asc) {
    var cmp = 0;
    if (col == 0) {
      cmp = aId < bId ? -1 : (aId > bId ? 1 : 0);
    } else if (col == 1) {
      cmp = _cmpName(aId, bId);
    } else if (col == 2) {
      final ra = _catRank(aId % 5);
      final rb = _catRank(bId % 5);
      cmp = ra < rb ? -1 : (ra > rb ? 1 : 0);
    } else if (col == 3) {
      final sa = _scores[aId];
      final sb = _scores[bId];
      cmp = sa < sb ? -1 : (sa > sb ? 1 : 0);
    } else if (col == 4) {
      final ra = _statRank(aId % 3);
      final rb = _statRank(bId % 3);
      cmp = ra < rb ? -1 : (ra > rb ? 1 : 0);
    }
    return asc != 0 ? cmp : -cmp;
  }

  void _stableMergeSort(int n, int col, int asc) {
    if (n <= 1) return;
    var src = _filt;
    var dst = _mergeTmp;
    for (var width = 1; width < n; width <<= 1) {
      for (var left = 0; left < n; left += width << 1) {
        var mid = left + width;
        if (mid > n) mid = n;
        var right = left + (width << 1);
        if (right > n) right = n;
        var i = left;
        var j = mid;
        var k = left;
        while (i < mid && j < right) {
          if (_cmpRow(src[j], src[i], col, asc) < 0) {
            dst[k++] = src[j++];
          } else {
            dst[k++] = src[i++];
          }
        }
        while (i < mid) {
          dst[k++] = src[i++];
        }
        while (j < right) {
          dst[k++] = src[j++];
        }
      }
      final swap = src;
      src = dst;
      dst = swap;
    }
    if (!identical(src, _filt)) {
      for (var i = 0; i < n; i++) {
        _filt[i] = src[i];
      }
    }
  }

  @JSExport('stage_table_sort_trace')
  void stageTableSortTrace(JSUint32Array resultsJs) {}

  @JSExport('table_sort_trace_staged')
  int tableSortTraceStaged() {
    for (var i = 0; i < _rows; i++) {
      _scores[i] = (i * 37) % 1000;
      _filt[i] = i;
    }
    var filteredCount = _rows;
    var currentPage = 0;
    var pageSize = _page;
    var totalSorts = 0;
    var totalFilters = 0;

    _seed = 0x31415926;
    for (var a = 0; a < _actions; a++) {
      final opType = _randNext();
      if (opType < 0.35) {
        final col = (_randNext() * 5.0).toInt();
        final asc = _randNext() > 0.5 ? 1 : 0;
        _stableMergeSort(filteredCount, col, asc);
        totalSorts++;
      } else if (opType < 0.70) {
        final fIdx = (_randNext() * 6.0).toInt();
        var out = 0;
        if (fIdx == 5) {
          for (var i = 0; i < _rows; i++) {
            _filt[out++] = i;
          }
        } else {
          for (var i = 0; i < _rows; i++) {
            if ((i % 5) == fIdx) {
              _filt[out++] = i;
            }
          }
        }
        filteredCount = out;
        totalFilters++;
      } else if (opType < 0.90) {
        currentPage = (_randNext() * 20.0).toInt();
        pageSize = _page;
      } else {
        final rowId = (_randNext() * 5000.0).toInt();
        final newScore = (_randNext() * 1000.0).toInt();
        if (rowId >= 0 && rowId < _rows) {
          _scores[rowId] = newScore;
        }
      }
    }

    final pageStart = currentPage * pageSize;
    var pageEnd = pageStart + pageSize;
    if (pageEnd > filteredCount) pageEnd = filteredCount;
    var sliceLen = pageEnd - pageStart;
    if (sliceLen < 0) sliceLen = 0;
    var pageScoreSum = 0;
    for (var i = pageStart; i < pageEnd; i++) {
      pageScoreSum = (pageScoreSum + _scores[_filt[i]]) & _u32;
    }

    _results[0] = filteredCount;
    _results[1] = totalSorts;
    _results[2] = totalFilters;
    _results[3] = sliceLen;
    _results[4] = pageScoreSum;
    return pageScoreSum;
  }

  @JSExport('table_sort_trace_out')
  int tableSortTraceOut(int i) => _results[i];

  @JSExport('table_sort_trace')
  int tableSortTrace(JSUint32Array resultsJs) {
    stageTableSortTrace(resultsJs);
    final pageScoreSum = tableSortTraceStaged();
    resultsJs.toDart.setRange(0, 5, _results);
    return pageScoreSum;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(TableSortKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
