// dom-grid-movement Dart WasmGC kernel — exact mirror of grid_kernel.c.
//
// Generates the frozen 3,600-action trace from seed 0xc001d00d, simulates 128
// entities moving on a 64x64 grid with collision checks, writes [totalMoves,
// collisions, finalPosSum] into `resultsJs`, and returns finalPosSum
// (oracle: moves=2869, collisions=731, finalPosSum=33583).

import 'dart:js_interop';
import 'dart:typed_data';

const int _gridW = 64;
const int _gridH = 64;
const int _entities = 128;
const int _actions = 3600;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class GridMovementKernels {
  final Int32List _coords = Int32List(_entities * 2);
  final Uint32List _actionBuf = Uint32List(_actions);
  final Uint32List _results = Uint32List(3);

  int _seed = 0xc001d00d;

  int _nextRand() {
    _seed = (_seed ^ ((_seed << 13) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed.toSigned(32) >> 17) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed << 5) & _u32)) & _u32;
    return _seed;
  }

  void _generateActions() {
    _seed = 0xc001d00d;
    for (var i = 0; i < _actions; i++) {
      final r = _nextRand();
      final r2 = _nextRand();
      final entity = (r >>> 25) & 0x7f;
      final dir = (r2 >>> 30) & 3;
      _actionBuf[i] = (dir << 8) | entity;
    }
  }

  @JSExport('stage_grid_trace')
  void stageGridTrace(JSUint32Array resultsJs) {}

  @JSExport('grid_trace_staged')
  int gridTraceStaged() {
    for (var i = 0; i < _entities; i++) {
      _coords[i * 2] = (i * 3) % _gridW;
      _coords[i * 2 + 1] = (i * 3) ~/ _gridW;
    }
    _generateActions();

    var totalMoves = 0;
    var collisions = 0;
    for (var a = 0; a < _actions; a++) {
      final packed = _actionBuf[a];
      final entityId = packed & 0xff;
      final dir = (packed >>> 8) & 0xff;
      var newX = _coords[entityId * 2];
      var newY = _coords[entityId * 2 + 1];
      switch (dir) {
        case 0:
          if (newY > 0) newY--;
          break;
        case 1:
          if (newY < _gridH - 1) newY++;
          break;
        case 2:
          if (newX > 0) newX--;
          break;
        case 3:
          if (newX < _gridW - 1) newX++;
          break;
      }
      var occupied = false;
      for (var j = 0; j < _entities; j++) {
        if (j == entityId) continue;
        if (_coords[j * 2] == newX && _coords[j * 2 + 1] == newY) {
          occupied = true;
          collisions++;
          break;
        }
      }
      if (!occupied) {
        _coords[entityId * 2] = newX;
        _coords[entityId * 2 + 1] = newY;
        totalMoves++;
      }
    }

    var finalPosSum = 0;
    for (var i = 0; i < _entities; i++) {
      finalPosSum += _coords[i * 2] + _coords[i * 2 + 1] * _gridW;
    }
    _results[0] = totalMoves;
    _results[1] = collisions;
    _results[2] = finalPosSum;
    return finalPosSum;
  }

  @JSExport('grid_trace_out')
  int gridTraceOut(int i) => _results[i];

  @JSExport('grid_trace')
  int gridTrace(JSUint32Array resultsJs) {
    stageGridTrace(resultsJs);
    final finalPosSum = gridTraceStaged();
    resultsJs.toDart.setRange(0, 3, _results);
    return finalPosSum;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(GridMovementKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
