// vdom-diff-patch Dart WasmGC kernel — exact mirror of vdom_kernel.c.
//
// Generates the frozen 1,000-node treeA + treeB from SplitMix64 seed
// 3976273958, applies 250 edits (100 reorder / 100 attr / 50 text), diffs
// treeA vs treeB, and computes FNV-1a digests for canonical treeB
// (0x1a95add3) and the canonical sorted patch stream (0x7a3771a0).
//
// Results (u32 words written to caller-provided JSUint32Array):
//   [0] patches (=250)  [1] op1 (=50)  [2] op2 (=100)  [3] op6 (=100)
//   [4] treeB_fnv (=0x1a95add3)        [5] patch_fnv (=0x7a3771a0)

import 'dart:js_interop';
import 'dart:typed_data';

const int _nodeCount = 1000;
const int _textThreshold = 333;
const int _maxChildren = 3;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class VdomKernels {
  // SplitMix64 state (Dart int is 64-bit two's complement, identical bit
  // semantics to uint64_t for +, *, ^, and >>>).
  int _smState = 0;

  // Tree A storage.
  final Int16List _aTag = Int16List(_nodeCount);
  final Int16List _aKey = Int16List(_nodeCount);
  final Int16List _aAttrKey = Int16List(_nodeCount);
  final Int16List _aAttrVal = Int16List(_nodeCount);
  final Int16List _aTextId = Int16List(_nodeCount);
  final Uint16List _aChildCount = Uint16List(_nodeCount);
  final Uint16List _aChildren = Uint16List(_nodeCount * _maxChildren);

  // Tree B storage.
  final Int16List _bTag = Int16List(_nodeCount);
  final Int16List _bKey = Int16List(_nodeCount);
  final Int16List _bAttrKey = Int16List(_nodeCount);
  final Int16List _bAttrVal = Int16List(_nodeCount);
  final Int16List _bTextId = Int16List(_nodeCount);
  final Uint16List _bChildCount = Uint16List(_nodeCount);
  final Uint16List _bChildren = Uint16List(_nodeCount * _maxChildren);

  // Scratch lists for filter + shuffle.
  final Uint16List _items = Uint16List(_nodeCount);
  final Uint16List _chosen = Uint16List(_nodeCount);
  final Uint32List _results = Uint32List(6);

  int _fnvState = 0;
  int _op1 = 0;
  int _op2 = 0;
  int _op6 = 0;

  int _nextUint32() {
    _smState = _smState + 0x9e3779b97f4a7c15;
    var z = _smState;
    z = (z ^ (z >>> 30)) * 0xbf58476d1ce4e5b9;
    z = (z ^ (z >>> 27)) * 0x94d049bb133111eb;
    z = z ^ (z >>> 31);
    return z & _u32;
  }

  int _nextIntRange(int min, int max) {
    final span = max - min + 1;
    return min + (_nextUint32() % span);
  }

  void _fnvReset() {
    _fnvState = 0x811c9dc5;
  }

  void _fnvMixByte(int b) {
    _fnvState = ((_fnvState ^ (b & 0xff)) * 0x01000193) & _u32;
  }

  void _fnvMixU16(int v) {
    _fnvMixByte(v & 0xff);
    _fnvMixByte((v >>> 8) & 0xff);
  }

  void _fnvMixI16(int v) {
    final u = v & 0xffff;
    _fnvMixByte(u & 0xff);
    _fnvMixByte((u >>> 8) & 0xff);
  }

  void _generateTreeA() {
    _aTag[0] = 0;
    _aKey[0] = -1;
    _aAttrKey[0] = 0;
    _aAttrVal[0] = 1;
    _aTextId[0] = -1;
    _aChildCount[0] = 0;
    for (var id = 1; id < _nodeCount; id++) {
      final parentId = (id - 1) ~/ 3;
      var isText = false;
      if (id > _textThreshold) {
        isText = _nextIntRange(0, 4) == 0;
      }
      final tag = isText ? -1 : _nextIntRange(0, 6);
      final keyGate = _nextIntRange(0, 4);
      final key = keyGate == 0 ? _nextIntRange(100, 999) : -1;
      final attrKey = isText ? -1 : _nextIntRange(0, 15);
      final attrVal = isText ? -1 : _nextIntRange(0, 50);
      final textId = isText ? _nextIntRange(0, 100) : -1;
      _aTag[id] = tag;
      _aKey[id] = key;
      _aAttrKey[id] = attrKey;
      _aAttrVal[id] = attrVal;
      _aTextId[id] = textId;
      _aChildCount[id] = 0;
      final pcc = _aChildCount[parentId];
      _aChildren[parentId * _maxChildren + pcc] = id;
      _aChildCount[parentId] = pcc + 1;
    }
  }

  void _shuffle(int len) {
    for (var i = len - 1; i > 0; i--) {
      final j = _nextIntRange(0, i);
      final t = _items[i];
      _items[i] = _items[j];
      _items[j] = t;
    }
  }

  int _filterShuffle(int predicate, int take) {
    var len = 0;
    for (var id = 0; id < _nodeCount; id++) {
      bool keep;
      if (predicate == 0) {
        keep = _bChildCount[id] >= 2;
      } else if (predicate == 1) {
        keep = _bTag[id] != -1;
      } else {
        keep = _bTag[id] == -1;
      }
      if (keep) _items[len++] = id;
    }
    _shuffle(len);
    final limit = take < len ? take : len;
    for (var i = 0; i < limit; i++) {
      _chosen[i] = _items[i];
    }
    return limit;
  }

  void _cloneAToB() {
    for (var id = 0; id < _nodeCount; id++) {
      _bTag[id] = _aTag[id];
      _bKey[id] = _aKey[id];
      _bAttrKey[id] = _aAttrKey[id];
      _bAttrVal[id] = _aAttrVal[id];
      _bTextId[id] = _aTextId[id];
      final cc = _aChildCount[id];
      _bChildCount[id] = cc;
      final base = id * _maxChildren;
      for (var c = 0; c < cc; c++) {
        _bChildren[base + c] = _aChildren[base + c];
      }
    }
  }

  void _mixTreeBDfs(int id) {
    _fnvMixU16(id);
    _fnvMixI16(_bTag[id]);
    _fnvMixI16(_bKey[id]);
    _fnvMixI16(_bAttrKey[id]);
    _fnvMixI16(_bAttrVal[id]);
    _fnvMixI16(_bTextId[id]);
    final cc = _bChildCount[id];
    _fnvMixU16(cc);
    final base = id * _maxChildren;
    for (var c = 0; c < cc; c++) {
      _fnvMixU16(_bChildren[base + c]);
    }
    for (var c = 0; c < cc; c++) {
      _mixTreeBDfs(_bChildren[base + c]);
    }
  }

  bool _childrenDiffer(int id) {
    final cc = _bChildCount[id];
    if (_aChildCount[id] != cc) return true;
    final base = id * _maxChildren;
    for (var c = 0; c < cc; c++) {
      if (_aChildren[base + c] != _bChildren[base + c]) return true;
    }
    return false;
  }

  void _diffAndMixPatchStream() {
    var op1 = 0;
    var op2 = 0;
    var op6 = 0;
    // op 1: text updates
    for (var id = 0; id < _nodeCount; id++) {
      if (_bTag[id] == -1 && _aTextId[id] != _bTextId[id]) {
        op1++;
        _fnvMixByte(1);
        _fnvMixU16(id);
        _fnvMixI16(_bTextId[id]);
        _fnvMixI16(-1);
        _fnvMixI16(-1);
        _fnvMixI16(-1);
      }
    }
    // op 2: attribute set
    for (var id = 0; id < _nodeCount; id++) {
      if (_bTag[id] != -1 &&
          (_aAttrKey[id] != _bAttrKey[id] || _aAttrVal[id] != _bAttrVal[id])) {
        op2++;
        _fnvMixByte(2);
        _fnvMixU16(id);
        _fnvMixI16(-1);
        _fnvMixI16(_bAttrKey[id]);
        _fnvMixI16(_bAttrVal[id]);
        _fnvMixI16(-1);
      }
    }
    // op 6: child reorder
    for (var id = 0; id < _nodeCount; id++) {
      if (_bTag[id] != -1 && _childrenDiffer(id)) {
        op6++;
        final cc = _bChildCount[id];
        _fnvMixByte(6);
        _fnvMixU16(id);
        _fnvMixI16(cc);
        _fnvMixI16(-1);
        _fnvMixI16(-1);
        _fnvMixI16(cc);
        _fnvMixU16(cc);
        final base = id * _maxChildren;
        for (var c = 0; c < cc; c++) {
          _fnvMixU16(_bChildren[base + c]);
        }
      }
    }
    _op1 = op1;
    _op2 = op2;
    _op6 = op6;
  }

  @JSExport('stage_vdom_diff_trace')
  void stageVdomDiffTrace(JSUint32Array resultsJs) {}

  @JSExport('vdom_diff_trace_staged')
  int vdomDiffTraceStaged() {
    // Phase 1: generate treeA and clone to treeB
    _smState = 3976273958;
    _generateTreeA();
    _cloneAToB();

    // Phase 2: apply 250 frozen edits to treeB
    final reorderCount = _filterShuffle(0, 100);
    for (var i = 0; i < reorderCount; i++) {
      final id = _chosen[i];
      final cc = _bChildCount[id];
      if (cc >= 2) {
        final base = id * _maxChildren;
        final first = _bChildren[base];
        for (var c = 0; c < cc - 1; c++) {
          _bChildren[base + c] = _bChildren[base + c + 1];
        }
        _bChildren[base + cc - 1] = first;
      }
    }
    final attrCount = _filterShuffle(1, 100);
    for (var i = 0; i < attrCount; i++) {
      final id = _chosen[i];
      _bAttrVal[id] = (_bAttrVal[id] + 17) % 100;
    }
    final textCount = _filterShuffle(2, 50);
    for (var i = 0; i < textCount; i++) {
      final id = _chosen[i];
      _bTextId[id] = (_bTextId[id] + 31) % 100;
    }

    // Phase 3: diff treeA against treeB and hash both treeB and patches
    _fnvReset();
    _mixTreeBDfs(0);
    final treeBFnv = _fnvState;

    _fnvReset();
    _diffAndMixPatchStream();
    final patchFnv = _fnvState;
    final patches = _op1 + _op2 + _op6;

    _results[0] = patches;
    _results[1] = _op1;
    _results[2] = _op2;
    _results[3] = _op6;
    _results[4] = treeBFnv;
    _results[5] = patchFnv;
    return patches;
  }

  @JSExport('vdom_diff_trace_out')
  int vdomDiffTraceOut(int i) => _results[i];

  @JSExport('vdom_diff_trace')
  int vdomDiffTrace(JSUint32Array resultsJs) {
    stageVdomDiffTrace(resultsJs);
    final patches = vdomDiffTraceStaged();
    resultsJs.toDart.setRange(0, 6, _results);
    return patches;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(VdomKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
