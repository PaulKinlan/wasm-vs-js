// game-canvas-arcade Dart WasmGC kernel — exact mirror of arcade_kernel.c.
//
// Replays the 3,600-frame deterministic canvas arcade loop over the frozen
// 14,424-byte fixture (game-canvas-arcade-v1.bin) and writes the same four
// digests and four counters as the C, C++, Rust, AssemblyScript, and WAT
// kernels into a caller-owned Uint32Array.
//
// Dart ints are 64-bit signed, so every u32 wraparound operation (FNV-1a mix
// and modular sums) is masked explicitly with `& 0xFFFFFFFF`.

import 'dart:js_interop';
import 'dart:typed_data';

const int _fixtureBytes = 14424;
const int _frames = 3600;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class ArcadeKernels {
  final Uint8List _fixture = Uint8List(_fixtureBytes);
  final Uint32List _results = Uint32List(8);
  int _fixtureLen = 0;

  int _read16(int at) => _fixture[at] | (_fixture[at + 1] << 8);
  int _read32(int at) => (_read16(at) | (_read16(at + 2) << 16)) & _u32;

  int _mix(int h, int v) => ((h ^ v) * 16777619) & _u32;

  @JSExport('stage_arcade_trace')
  void stageArcadeTrace(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    _fixtureLen = fixtureLen;
    if (fixtureLen == _fixtureBytes) {
      _fixture.setRange(0, _fixtureBytes, fixtureJs.toDart);
    }
  }

  @JSExport('arcade_trace_staged')
  int arcadeTraceStaged() {
    if (_fixtureLen != _fixtureBytes) return 1;
    if (_read32(0) != _frames) return 2;

    var state = 0x54a1c9e7;
    var draw = 0x9e3779b9;
    var audio = 0x243f6a88;
    var x = 640;
    var y = 600;
    var score = 0;
    var lives = 3;
    var entityUpdates = 0;
    var collisionTests = 0;
    var drawCommands = 0;
    var audioEvents = 0;

    for (var frame = 0; frame < _frames; frame++) {
      final control = _read32(24 + frame * 4);
      x = (x +
              ((control & 1) != 0 ? -7 : 0) +
              ((control & 2) != 0 ? 7 : 0) +
              1280) %
          1280;
      y += ((control & 4) != 0 ? -5 : 0) + ((control & 8) != 0 ? 5 : 0);
      if (y < 0) y = 0;
      if (y > 719) y = 719;
      final active = 32 + ((control >>> 8) & 31);
      draw = _mix(_mix(_mix(draw, 0), frame), 0x050002d0);
      drawCommands++;
      for (var entity = 0; entity < active; entity++) {
        state = _mix(state, (frame * 131 + entity * 17 + control) & _u32);
        entityUpdates++;
        state = _mix(state, (x + y + entity) & _u32);
        collisionTests++;
        draw = _mix(_mix(_mix(_mix(draw, 2), frame), entity), state);
        drawCommands++;
        if ((state & 2047) == 0) {
          score = (score + 10) & _u32;
          audio = _mix(_mix(_mix(audio, 1), frame), entity);
          audioEvents++;
        }
      }
      draw = _mix(_mix(_mix(_mix(draw, 1), frame), x), y);
      draw = _mix(_mix(_mix(draw, 3), score), lives);
      drawCommands += 2;
      if ((control & 0xff00) == 0xff00 && lives > 0) {
        lives--;
        audio = _mix(_mix(_mix(audio, 2), frame), lives);
        audioEvents++;
      }
      state = _mix(state, (x ^ (y << 11) ^ score ^ lives) & _u32);
    }

    final semantic = _mix(_mix(state, draw), audio);
    _results[0] = semantic;
    _results[1] = state;
    _results[2] = draw;
    _results[3] = audio;
    _results[4] = entityUpdates;
    _results[5] = collisionTests;
    _results[6] = drawCommands;
    _results[7] = audioEvents;
    return 0;
  }

  @JSExport('arcade_trace_out')
  int arcadeTraceOut(int i) => _results[i];

  @JSExport('arcade_trace')
  int arcade_trace(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    stageArcadeTrace(fixtureJs, resultsJs, fixtureLen);
    final status = arcadeTraceStaged();
    if (status == 0) {
      resultsJs.toDart.setRange(0, 8, _results);
    }
    return status;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ArcadeKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
