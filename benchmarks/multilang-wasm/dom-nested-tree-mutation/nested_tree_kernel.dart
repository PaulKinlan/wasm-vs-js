// dom-nested-tree-mutation Dart WasmGC kernel — exact mirror of nested_tree_kernel.c.
//
// Generates the frozen 1,200-action trace from seed 0x5e6f7788, mutates a
// 500-node tree via insert_child/remove_node/move_subtree/update_attr/
// replace_node, writes [totalMutations, attrUpdates, finalNodeCount,
// finalNodeIdSum] into `resultsJs`, and returns finalNodeIdSum
// (oracle: 644, 199, 495, 272047).

import 'dart:js_interop';
import 'dart:typed_data';

const int _initialNodes = 500;
const int _actions = 1200;
const int _maxNodes = 2000;
const int _parentMissing = -2;
const int _parentRoot = -1;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class NestedTreeKernels {
  final Int32List _parent = Int32List(_maxNodes);
  final Uint32List _results = Uint32List(4);
  int _seed = 0x5e6f7788;

  double _randNext() {
    _seed = (_seed ^ ((_seed << 13) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed.toSigned(32) >> 17) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed << 5) & _u32)) & _u32;
    return _seed / 4294967296.0;
  }

  @JSExport('stage_nested_tree_trace')
  void stageNestedTreeTrace(JSUint32Array resultsJs) {}

  @JSExport('nested_tree_trace_staged')
  int nestedTreeTraceStaged() {
    for (var i = 0; i < _maxNodes; i++) {
      _parent[i] = _parentMissing;
    }
    _parent[0] = _parentRoot;
    for (var i = 1; i < _initialNodes; i++) {
      _parent[i] = (i - 1) ~/ 3;
    }
    var nodeCount = _initialNodes;

    _seed = 0x5e6f7788;
    var totalMutations = 0;
    var attrUpdates = 0;

    for (var a = 0; a < _actions; a++) {
      final op = (_randNext() * 5.0).toInt();
      final targetId = (_randNext() * 400.0).toInt();
      final parentId = (_randNext() * 400.0).toInt();
      _randNext(); // attrName
      _randNext(); // attrValue
      final actionId = a + 500;

      if (op == 0) {
        if (parentId < _maxNodes && _parent[parentId] != _parentMissing) {
          if (actionId < _maxNodes && _parent[actionId] == _parentMissing) {
            _parent[actionId] = parentId;
            nodeCount++;
            totalMutations++;
          }
        }
      } else if (op == 1) {
        if (targetId > 0 &&
            targetId < _maxNodes &&
            _parent[targetId] != _parentMissing) {
          _parent[targetId] = _parentMissing;
          nodeCount--;
          totalMutations++;
        }
      } else if (op == 2) {
        if (targetId > 0 &&
            targetId < _maxNodes &&
            _parent[targetId] != _parentMissing &&
            parentId < _maxNodes &&
            _parent[parentId] != _parentMissing &&
            targetId != parentId) {
          _parent[targetId] = parentId;
          totalMutations++;
        }
      } else if (op == 3) {
        if (targetId < _maxNodes && _parent[targetId] != _parentMissing) {
          attrUpdates++;
        }
      } else if (op == 4) {
        if (targetId > 0 &&
            targetId < _maxNodes &&
            _parent[targetId] != _parentMissing) {
          totalMutations++;
        }
      }
    }

    var idSum = 0;
    for (var i = 0; i < _maxNodes; i++) {
      if (_parent[i] != _parentMissing) {
        idSum = (idSum + i) & _u32;
      }
    }
    _results[0] = totalMutations;
    _results[1] = attrUpdates;
    _results[2] = nodeCount;
    _results[3] = idSum;
    return idSum;
  }

  @JSExport('nested_tree_trace_out')
  int nestedTreeTraceOut(int i) => _results[i];

  @JSExport('nested_tree_trace')
  int nestedTreeTrace(JSUint32Array resultsJs) {
    stageNestedTreeTrace(resultsJs);
    final idSum = nestedTreeTraceStaged();
    resultsJs.toDart.setRange(0, 4, _results);
    return idSum;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(NestedTreeKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
