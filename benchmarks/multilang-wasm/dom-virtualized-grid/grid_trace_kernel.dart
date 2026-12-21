// dom-virtualized-grid-v1 Dart WasmGC kernel — exact mirror of grid_trace_kernel.c.
//
// Replays the frozen 1,604,864-byte fixture (100,000 rows × 16B + 300 actions
// × 16B) with stable bottom-up merge sort, group filtering, virtualized DOM
// slot reconciliation, and inline FNV-1a command-stream hashing. Writes all 18
// u32 counters + final checkpoint + digest into `resultsJs` and returns 0 on
// success (oracle commandDigest: 0x83889fa4).

import 'dart:js_interop';
import 'dart:typed_data';

const int _rows = 100000;
const int _actions = 300;
const int _headerBytes = 64;
const int _rowBytes = 16;
const int _actionBytes = 16;
const int _fixtureBytes =
    _headerBytes + _rows * _rowBytes + _actions * _actionBytes;
const int _magic = 0x31445247;
const int _empty = 0xFFFFFFFF;
const int _maxMounted = 28;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class VirtualizedGridKernels {
  final Int32List _scores = Int32List(_rows);
  final Uint32List _groups = Uint32List(_rows);
  final Uint32List _orderRows = Uint32List(_rows);
  final Uint32List _scratchRows = Uint32List(_rows);
  final Uint32List _filteredRows = Uint32List(_rows);

  final Uint32List _slotRows = Uint32List(_maxMounted);
  final Int32List _slotScores = Int32List(_maxMounted);
  final Uint32List _slotIndexes = Uint32List(_maxMounted);
  final Uint32List _slotSelected = Uint32List(_maxMounted);
  final Uint32List _slotPositions = Uint32List(_maxMounted);
  final Uint32List _visible = Uint32List(_maxMounted);
  final Uint8List _used = Uint8List(_maxMounted);

  Uint8List _fixture = Uint8List(0);
  int _fixtureLen = 0;
  final Uint32List _results = Uint32List(18);

  int _slotCount = 0;
  int _commandDigest = 0;
  int _commandCount = 0;
  int _rowsScanned = 0;
  int _comparisons = 0;
  int _events = 0;
  int _physicalCreates = 0;
  int _physicalReuses = 0;
  int _physicalUpdates = 0;
  int _physicalPlacements = 0;
  int _physicalHides = 0;
  int _focusOperations = 0;
  int _layoutReads = 0;
  int _filteredLength = 0;
  int _finalStart = 0;
  int _finalEnd = 0;
  int _finalVisibleLength = 0;
  int _focused = _empty;
  int _selected = _empty;
  int _filterGroup = _empty;
  int _scrollOffset = 0;

  int _read32(int at) =>
      (_fixture[at] |
          (_fixture[at + 1] << 8) |
          (_fixture[at + 2] << 16) |
          (_fixture[at + 3] << 24)) &
      _u32;

  void _hashU32(int value) {
    var v = value & _u32;
    for (var i = 0; i < 4; i++) {
      _commandDigest = ((_commandDigest ^ (v & 0xff)) * 0x01000193) & _u32;
      v >>>= 8;
    }
  }

  void _emit(int op, int a, int b, int c, int d, int e) {
    _hashU32(op);
    _hashU32(a);
    _hashU32(b);
    _hashU32(c);
    _hashU32(d);
    _hashU32(e);
    _commandCount++;
  }

  int _compareRows(int a, int b, int direction) {
    final sa = _scores[a];
    final sb = _scores[b];
    if (sa != sb) {
      return direction != 0 ? (sb - sa) : (sa - sb);
    }
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }

  void _rebuildFilter(int fg) {
    _filteredLength = 0;
    for (var i = 0; i < _rows; i++) {
      final row = _orderRows[i];
      _rowsScanned++;
      if (fg == _empty || _groups[row] == fg) {
        _filteredRows[_filteredLength++] = row;
      }
    }
  }

  void _stableSort(int direction, int fg) {
    var source = _orderRows;
    var target = _scratchRows;
    for (var width = 1; width < _rows; width *= 2) {
      for (var left = 0; left < _rows; left += width * 2) {
        final middle = left + width < _rows ? left + width : _rows;
        final right = left + width * 2 < _rows ? left + width * 2 : _rows;
        var i = left;
        var j = middle;
        var out = left;
        while (i < middle && j < right) {
          _comparisons++;
          if (_compareRows(source[i], source[j], direction) <= 0) {
            target[out++] = source[i++];
          } else {
            target[out++] = source[j++];
          }
        }
        while (i < middle) {
          target[out++] = source[i++];
        }
        while (j < right) {
          target[out++] = source[j++];
        }
      }
      final swap = source;
      source = target;
      target = swap;
    }
    if (!identical(source, _orderRows)) {
      for (var i = 0; i < _rows; i++) {
        _orderRows[i] = source[i];
      }
    }
    _rebuildFilter(fg);
  }

  int _visibleIndex(int row, int length) {
    for (var i = 0; i < length; i++) {
      if (_visible[i] == row) return i;
    }
    return -1;
  }

  void _reconcile(int actionIndex) {
    const visibleRows = 20;
    const overscan = 4;
    final quotient = _scrollOffset ~/ 24;
    final base = _filteredLength < quotient ? _filteredLength : quotient;
    final start = base > overscan ? base - overscan : 0;
    final upper = base + visibleRows + overscan;
    final end = upper < _filteredLength ? upper : _filteredLength;
    final visibleLength = end - start;

    for (var i = 0; i < _maxMounted; i++) {
      _used[i] = 0;
    }
    for (var i = 0; i < visibleLength; i++) {
      _visible[i] = _filteredRows[start + i];
    }

    for (var position = 0; position < visibleLength; position++) {
      final row = _visible[position];
      var slot = -1;
      for (var candidate = 0; candidate < _slotCount; candidate++) {
        if (_slotRows[candidate] == row) {
          slot = candidate;
          break;
        }
      }
      final isSelected = row == _selected ? 1 : 0;
      if (slot < 0) {
        for (var candidate = 0; candidate < _slotCount; candidate++) {
          if (_visibleIndex(_slotRows[candidate], visibleLength) < 0 &&
              _used[candidate] == 0) {
            slot = candidate;
            break;
          }
        }
        if (slot < 0) {
          if (_slotCount >= _maxMounted) return;
          slot = _slotCount++;
          _emit(1, slot, row, start + position, _scores[row], isSelected);
          _physicalCreates++;
        } else {
          _emit(2, slot, row, start + position, _scores[row], isSelected);
          _physicalReuses++;
        }
        _slotRows[slot] = row;
        _slotScores[slot] = _scores[row];
        _slotIndexes[slot] = start + position;
        _slotSelected[slot] = isSelected;
      } else if (_slotScores[slot] != _scores[row] ||
          _slotIndexes[slot] != start + position ||
          _slotSelected[slot] != isSelected) {
        _emit(3, slot, row, start + position, _scores[row], isSelected);
        _physicalUpdates++;
        _slotScores[slot] = _scores[row];
        _slotIndexes[slot] = start + position;
        _slotSelected[slot] = isSelected;
      }
      _used[slot] = 1;
      if (_slotPositions[slot] != position) {
        _emit(4, slot, position, row, start + position, 0);
        _physicalPlacements++;
        _slotPositions[slot] = position;
      }
    }

    for (var slot = 0; slot < _slotCount; slot++) {
      if (_used[slot] == 0 && _slotRows[slot] != _empty) {
        _emit(5, slot, _slotRows[slot], 0, 0, 0);
        _physicalHides++;
        _slotRows[slot] = _empty;
        _slotPositions[slot] = _empty;
      }
    }

    for (var slot = 0; slot < _slotCount; slot++) {
      if (_slotRows[slot] == _focused) {
        _emit(6, slot, _focused, 0, 0, 0);
        _focusOperations++;
        break;
      }
    }

    _emit(7, actionIndex, visibleLength, start, end, _filteredLength);
    _layoutReads++;
    _finalStart = start;
    _finalEnd = end;
    _finalVisibleLength = visibleLength;
  }

  @JSExport('stage_grid_trace')
  void stageGridTrace(
      JSUint8Array fixtureJs, JSUint32Array resultsJs, int fixtureLen) {
    final src = fixtureJs.toDart;
    final n = src.length;
    _fixture = Uint8List(n)..setRange(0, n, src);
    _fixtureLen = fixtureLen;
  }

  @JSExport('grid_trace_staged')
  int gridTraceStaged() {
    if (_fixtureLen != _fixtureBytes) return 1;
    if (_read32(0) != _magic ||
        _read32(4) != 1 ||
        _read32(8) != _rows ||
        _read32(12) != _actions) {
      return 2;
    }

    _commandDigest = 0x811c9dc5;
    _commandCount = 0;
    _rowsScanned = 0;
    _comparisons = 0;
    _events = 0;
    _physicalCreates = 0;
    _physicalReuses = 0;
    _physicalUpdates = 0;
    _physicalPlacements = 0;
    _physicalHides = 0;
    _focusOperations = 0;
    _layoutReads = 0;
    _filteredLength = _rows;
    _focused = _empty;
    _selected = _empty;
    _filterGroup = _empty;
    _scrollOffset = 0;
    _slotCount = 0;
    for (var i = 0; i < _maxMounted; i++) {
      _slotRows[i] = _empty;
      _slotIndexes[i] = _empty;
      _slotPositions[i] = _empty;
      _slotSelected[i] = 0;
      _slotScores[i] = 0;
    }

    var rowOffset = _headerBytes;
    for (var i = 0; i < _rows; i++) {
      final id = _read32(rowOffset);
      if (id != i) return 3;
      _scores[id] = _read32(rowOffset + 4).toSigned(32);
      _groups[id] = _read32(rowOffset + 8);
      _orderRows[i] = id;
      _filteredRows[i] = id;
      rowOffset += _rowBytes;
    }

    const actionOffset = _headerBytes + _rows * _rowBytes;
    for (var action = 0; action < _actions; action++) {
      final at = actionOffset + action * _actionBytes;
      if (_read32(at) != action * 100) return 4;
      final type = _read32(at + 4);
      final a = _read32(at + 8);
      final b = _read32(at + 12);
      if (type == 0) {
        final maxOffset =
            _filteredLength > 20 ? (_filteredLength - 20) * 24 : 0;
        _scrollOffset = a < maxOffset ? a : maxOffset;
      } else if (type == 1) {
        _filterGroup = a;
        _rebuildFilter(_filterGroup);
        _scrollOffset = 0;
      } else if (type == 2) {
        _stableSort(a & 1, _filterGroup);
      } else if (type == 3) {
        if (a >= _rows) return 5;
        _scores[a] = b.toSigned(32);
        _selected = a;
      } else if (type == 4) {
        if (a == _empty) {
          final quot = _scrollOffset ~/ 24;
          var basePos = quot + 5;
          if (basePos >= _filteredLength) basePos = _filteredLength - 1;
          _focused = _filteredRows[basePos];
        } else {
          if (a >= _rows) return 6;
          _focused = a;
        }
        _selected = _focused;
      } else {
        return 7;
      }
      _events++;
      _reconcile(action);
    }

    _results[0] = _commandDigest;
    _results[1] = _rowsScanned;
    _results[2] = _comparisons;
    _results[3] = _events;
    _results[4] = _commandCount;
    _results[5] = _physicalCreates;
    _results[6] = _physicalReuses;
    _results[7] = _physicalUpdates;
    _results[8] = _physicalPlacements;
    _results[9] = _physicalHides;
    _results[10] = _focusOperations;
    _results[11] = _layoutReads;
    _results[12] = _finalStart;
    _results[13] = _finalEnd;
    _results[14] = _finalVisibleLength;
    _results[15] = _focused;
    _results[16] = _selected;
    _results[17] = _filteredLength;
    return 0;
  }

  @JSExport('grid_trace_out')
  int gridTraceOut(int i) => _results[i];

  @JSExport('grid_trace')
  int gridTrace(JSUint8Array fixtureJs, JSUint32Array resultsJs, int fixtureLen) {
    stageGridTrace(fixtureJs, resultsJs, fixtureLen);
    final status = gridTraceStaged();
    if (status == 0) {
      resultsJs.toDart.setRange(0, 18, _results);
    }
    return status;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(VirtualizedGridKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
