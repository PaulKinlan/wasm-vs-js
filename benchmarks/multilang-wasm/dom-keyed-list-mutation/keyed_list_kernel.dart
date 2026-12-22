// dom-keyed-list-mutation Dart WasmGC kernel — exact mirror of keyed_list_kernel.c.
//
// Generates the frozen 2,000-action trace from seed 0x1a2b3c4d, applies keyed
// insert/remove/swap/update/move over a 1,000-item flat list, writes
// [patchesCount, textMutations, finalItemCount, finalKeySum] into `resultsJs`,
// and returns finalKeySum (oracle: 1853, 375, 1059, 520890).

import 'dart:js_interop';
import 'dart:typed_data';

const int _initialItems = 1000;
const int _actions = 2000;
const int _itemsMax = 4900;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class KeyedListKernels {
  final Int32List _items = Int32List(_itemsMax);
  final Uint32List _results = Uint32List(4);
  int _seed = 0x1a2b3c4d;

  double _randNext() {
    _seed = (_seed ^ ((_seed << 13) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed.toSigned(32) >> 17) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed << 5) & _u32)) & _u32;
    return _seed / 4294967296.0;
  }

  @JSExport('stage_keyed_list_trace')
  void stageKeyedListTrace(JSUint32Array resultsJs) {}

  @JSExport('keyed_list_trace_staged')
  int keyedListTraceStaged() {
    var count = _initialItems;
    for (var i = 0; i < _initialItems; i++) {
      _items[i] = i;
    }

    _seed = 0x1a2b3c4d;
    var patches = 0;
    var textMutations = 0;

    for (var a = 0; a < _actions; a++) {
      final op = (_randNext() * 5.0).toInt();
      final key = (_randNext() * 1000.0).toInt();
      final targetKey = (_randNext() * 1000.0).toInt();
      _randNext(); // discard text rng draw

      if (op == 0) {
        if (count < _itemsMax) {
          _items[count++] = key;
          patches++;
        }
      } else if (op == 1) {
        var idx = -1;
        for (var i = 0; i < count; i++) {
          if (_items[i] == key) {
            idx = i;
            break;
          }
        }
        if (idx >= 0) {
          for (var i = idx; i < count - 1; i++) {
            _items[i] = _items[i + 1];
          }
          count--;
          patches++;
        }
      } else if (op == 2) {
        if (count >= 2) {
          final idx1 = key % count;
          final idx2 = targetKey % count;
          final tmp = _items[idx1];
          _items[idx1] = _items[idx2];
          _items[idx2] = tmp;
          patches += 2;
        }
      } else if (op == 3) {
        var idx = -1;
        for (var i = 0; i < count; i++) {
          if (_items[i] == key) {
            idx = i;
            break;
          }
        }
        if (idx >= 0) textMutations++;
      } else if (op == 4) {
        if (count >= 2) {
          var idx = -1;
          for (var i = 0; i < count; i++) {
            if (_items[i] == key) {
              idx = i;
              break;
            }
          }
          if (idx >= 0) {
            final moved = _items[idx];
            for (var i = idx; i < count - 1; i++) {
              _items[i] = _items[i + 1];
            }
            count--;
            final targetIdx = targetKey % count;
            for (var i = count; i > targetIdx; i--) {
              _items[i] = _items[i - 1];
            }
            _items[targetIdx] = moved;
            count++;
            patches++;
          }
        }
      }
    }

    var keySum = 0;
    for (var i = 0; i < count; i++) {
      keySum = (keySum + _items[i]) & _u32;
    }
    _results[0] = patches;
    _results[1] = textMutations;
    _results[2] = count;
    _results[3] = keySum;
    return keySum;
  }

  @JSExport('keyed_list_trace_out')
  int keyedListTraceOut(int i) => _results[i];

  @JSExport('keyed_list_trace')
  int keyedListTrace(JSUint32Array resultsJs) {
    stageKeyedListTrace(resultsJs);
    final keySum = keyedListTraceStaged();
    resultsJs.toDart.setRange(0, 4, _results);
    return keySum;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(KeyedListKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
