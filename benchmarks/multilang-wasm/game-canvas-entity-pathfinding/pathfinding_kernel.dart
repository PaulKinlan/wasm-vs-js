// game-canvas-entity-pathfinding Dart WasmGC kernel — exact mirror of
// pathfinding_kernel.c.
//
// Runs 128 A* pathfinding requests on a 256x256 grid followed by a 1,800-frame
// 4,096-entity ECS update over the frozen 106,552-byte fixture
// (game-canvas-entity-pathfinding-v1.bin), writing the seven digests and five
// counters into a caller-owned Uint32Array.
//
// Dart ints are 64-bit signed, so every u32 wraparound operation is masked
// explicitly with `& 0xFFFFFFFF`.

import 'dart:js_interop';
import 'dart:typed_data';

const int _fixtureBytes = 106552;
const int _gridCells = 65536;
const int _heapCapacity = 131072;
const int _entities = 4096;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class PathfindingKernels {
  final Uint8List _fixture = Uint8List(_fixtureBytes);
  final Int32List _astarG = Int32List(_gridCells);
  final Int32List _astarParent = Int32List(_gridCells);
  final Uint16List _astarSeen = Uint16List(_gridCells);
  final Uint16List _astarClosed = Uint16List(_gridCells);
  final Uint32List _heapNode = Uint32List(_heapCapacity);
  final Uint32List _heapF = Uint32List(_heapCapacity);
  final Uint16List _entityX = Uint16List(_entities);
  final Uint16List _entityY = Uint16List(_entities);
  final Int8List _entityVx = Int8List(_entities);
  final Int8List _entityVy = Int8List(_entities);
  final Uint32List _results = Uint32List(12);
  int _fixtureLen = 0;

  int _heapLength = 0;
  int _frontierOperations = 0;
  int _poppedF = 0;

  int _read16(int at) => _fixture[at] | (_fixture[at + 1] << 8);
  int _read32(int at) => (_read16(at) | (_read16(at + 2) << 16)) & _u32;

  int _mix(int h, int v) => ((h ^ v) * 16777619) & _u32;

  bool _heapLess(int af, int an, int bf, int bn) =>
      af != bf ? af < bf : an < bn;

  bool _heapPush(int node, int f) {
    if (_heapLength >= _heapCapacity) return false;
    _frontierOperations++;
    var index = _heapLength++;
    while (index > 0) {
      final up = (index - 1) >> 1;
      if (!_heapLess(f, node, _heapF[up], _heapNode[up])) break;
      _heapF[index] = _heapF[up];
      _heapNode[index] = _heapNode[up];
      index = up;
    }
    _heapF[index] = f;
    _heapNode[index] = node;
    return true;
  }

  int _heapPop() {
    _frontierOperations++;
    final firstNode = _heapNode[0];
    _poppedF = _heapF[0];
    final lastIndex = --_heapLength;
    if (_heapLength > 0) {
      final lastNode = _heapNode[lastIndex];
      final lastF = _heapF[lastIndex];
      var index = 0;
      for (;;) {
        final left = (index << 1) + 1;
        if (left >= _heapLength) break;
        final right = left + 1;
        var child = left;
        if (right < _heapLength &&
            _heapLess(
              _heapF[right],
              _heapNode[right],
              _heapF[left],
              _heapNode[left],
            )) {
          child = right;
        }
        if (!_heapLess(_heapF[child], _heapNode[child], lastF, lastNode)) {
          break;
        }
        _heapF[index] = _heapF[child];
        _heapNode[index] = _heapNode[child];
        index = child;
      }
      _heapF[index] = lastF;
      _heapNode[index] = lastNode;
    }
    return firstNode;
  }

  @JSExport('stage_pathfinding_trace')
  void stagePathfindingTrace(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    _fixtureLen = fixtureLen;
    if (fixtureLen == _fixtureBytes) {
      _fixture.setRange(0, _fixtureBytes, fixtureJs.toDart);
    }
  }

  @JSExport('pathfinding_trace_staged')
  int pathfindingTraceStaged() {
    if (_fixtureLen != _fixtureBytes) return 1;
    if (_read32(0) != 256 || _read32(8) != 4096) return 2;

    _astarSeen.fillRange(0, _gridCells, 0);
    _astarClosed.fillRange(0, _gridCells, 0);

    const mapOffset = 24;
    const entityOffset = mapOffset + 65536;
    const pathOffset = entityOffset + 4096 * 8;
    const controlOffset = pathOffset + 128 * 8;

    var stamp = 0;
    var state = 0xa1427b39;
    var pathDigest = 0x13198a2e;
    var tieDigest = 0x03707344;
    var expanded = 0;
    _frontierOperations = 0;
    var systemUpdates = 0;
    var drawCommands = 0;
    var audioEvents = 0;

    for (var request = 0; request < 128; request++) {
      stamp = (stamp + 1) & 0xFFFF;
      _heapLength = 0;
      final reqAt = pathOffset + request * 8;
      final start = _read16(reqAt) + _read16(reqAt + 2) * 256;
      final goal = _read16(reqAt + 4) + _read16(reqAt + 6) * 256;
      final gx = goal & 255;
      final gy = goal >> 8;
      _astarSeen[start] = stamp;
      _astarG[start] = 0;
      _astarParent[start] = -1;
      if (!_heapPush(
        start,
        ((start & 255) - gx).abs() + ((start >> 8) - gy).abs(),
      )) {
        return 3;
      }
      var requestTie = 0x85a308d3;
      while (_heapLength > 0) {
        final node = _heapPop();
        final f = _poppedF;
        if (_astarClosed[node] == stamp) continue;
        requestTie = _mix(_mix(requestTie, f), node);
        _astarClosed[node] = stamp;
        expanded++;
        state = _mix(
          state,
          (node ^ (request << 16) ^ (_astarG[node] & _u32)) & _u32,
        );
        if (node == goal) break;
        final x = node & 255;
        final y = node >> 8;
        final nextCost = _astarG[node] + 1;
        for (var i = 0; i < 4; i++) {
          int next;
          switch (i) {
            case 0:
              next = y > 0 ? node - 256 : -1;
              break;
            case 1:
              next = x > 0 ? node - 1 : -1;
              break;
            case 2:
              next = x < 255 ? node + 1 : -1;
              break;
            default:
              next = y < 255 ? node + 256 : -1;
          }
          if (next < 0) continue;
          if (_fixture[mapOffset + next] != 0 || _astarClosed[next] == stamp) {
            continue;
          }
          if (_astarSeen[next] != stamp || nextCost < _astarG[next]) {
            _astarSeen[next] = stamp;
            _astarG[next] = nextCost;
            _astarParent[next] = node;
            final estimate =
                nextCost + ((next & 255) - gx).abs() + ((next >> 8) - gy).abs();
            if (!_heapPush(next, estimate)) return 3;
          }
        }
      }
      var requestPath = 0xa4093822;
      if (_astarClosed[goal] == stamp) {
        var node = goal;
        while (node >= 0) {
          requestPath = _mix(requestPath, node);
          node = _astarParent[node];
        }
      } else {
        requestPath = _mix(requestPath, 0xffffffff);
      }
      pathDigest = _mix(_mix(pathDigest, request), requestPath);
      tieDigest = _mix(_mix(tieDigest, request), requestTie);
    }

    for (var entity = 0; entity < _entities; entity++) {
      final at = entityOffset + entity * 8;
      _entityX[entity] = _read16(at);
      _entityY[entity] = _read16(at + 2);
      _entityVx[entity] = _read16(at + 4) - 3;
      _entityVy[entity] = _read16(at + 6) - 3;
    }

    var ecs = 0x299f31d0;
    var animation = 0x082efa98;
    var draw = 0xec4e6c89;
    var audio = 0x452821e6;

    for (var frame = 0; frame < 1800; frame++) {
      final control = _read32(controlOffset + frame * 4);
      final cx = control & 1;
      final cy = (control >>> 1) & 1;
      final animBits = (frame << 12) ^ ((control >>> 16) & 15);
      for (var entity = 0; entity < _entities; entity++) {
        final nx = (_entityX[entity] + _entityVx[entity] + cx + 256) & 255;
        final ny = (_entityY[entity] + _entityVy[entity] + cy + 256) & 255;
        _entityX[entity] = nx;
        _entityY[entity] = ny;
        final packed = (nx ^ (ny << 8) ^ entity ^ control) & _u32;
        ecs = _mix(ecs, packed);
        state = _mix(state, packed);
        systemUpdates++;
        animation = _mix(animation, (entity ^ animBits) & _u32);
        draw = _mix(_mix(_mix(draw, entity), nx), ny);
        drawCommands++;
      }
      if ((control & 1023) == 0) {
        audio = _mix(_mix(audio, frame), control);
        audioEvents++;
      }
    }

    var semantic = state;
    semantic = _mix(semantic, pathDigest);
    semantic = _mix(semantic, tieDigest);
    semantic = _mix(semantic, ecs);
    semantic = _mix(semantic, animation);
    semantic = _mix(semantic, draw);
    semantic = _mix(semantic, audio);

    _results[0] = semantic;
    _results[1] = pathDigest;
    _results[2] = tieDigest;
    _results[3] = ecs;
    _results[4] = animation;
    _results[5] = draw;
    _results[6] = audio;
    _results[7] = systemUpdates;
    _results[8] = expanded;
    _results[9] = _frontierOperations;
    _results[10] = drawCommands;
    _results[11] = audioEvents;
    return 0;
  }

  @JSExport('pathfinding_trace_out')
  int pathfindingTraceOut(int i) => _results[i];

  @JSExport('pathfinding_trace')
  int pathfinding_trace(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    stagePathfindingTrace(fixtureJs, resultsJs, fixtureLen);
    final status = pathfindingTraceStaged();
    if (status == 0) {
      resultsJs.toDart.setRange(0, 12, _results);
    }
    return status;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(PathfindingKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
