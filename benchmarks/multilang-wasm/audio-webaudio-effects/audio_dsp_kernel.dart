// audio-webaudio-effects-v1 Dart WasmGC kernel — exact mirror of audio_dsp_kernel.c.
//
// Stereo 48 kHz biquad -> envelope follower + soft-knee compressor -> 16-tap
// FIR convolution over the reduced 48,000-frame fixture (48,015 output frames),
// using strict IEEE-754 f32 rounding on every arithmetic operation via a
// Float32List(1) staging slot (matching rigid_engine.dart).

import 'dart:js_interop';
import 'dart:typed_data';

const int _frames = 48000;
const int _blockFrames = 128;
const int _irLength = 16;
const int _outputFrames = 48015;
const int _resultWords = 5;
const int _u32 = 0xFFFFFFFF;

final Float32List _ir = Float32List.fromList(<double>[
  0.625,
  -0.1875,
  0.140625,
  0.10546875,
  -0.0791015625,
  0.059326171875,
  -0.04449462890625,
  0.0333709716796875,
  -0.025028228759765625,
  0.01877117156982422,
  -0.014078378677368164,
  0.010558784008026123,
  -0.007919088006019592,
  0.005939316004514694,
  -0.004454487003386021,
  0.0033408652525395155,
]);

class _ChannelState {
  double z1 = 0.0;
  double z2 = 0.0;
  double envelope = 0.0;
  final Float32List history = Float32List(_irLength);
  int cursor = 0;

  void reset() {
    z1 = 0.0;
    z2 = 0.0;
    envelope = 0.0;
    history.fillRange(0, _irLength, 0.0);
    cursor = 0;
  }
}

@JSExport()
class AudioDspKernels {
  final Float32List _f32Buf = Float32List(1);
  final Float32List _leftIn = Float32List(_frames);
  final Float32List _rightIn = Float32List(_frames);
  final Float32List _leftOut = Float32List(_outputFrames);
  final Float32List _rightOut = Float32List(_outputFrames);
  final Float32List _outMem = Float32List(_outputFrames * 2);
  late final Uint8List _outBytes = _outMem.buffer.asUint8List(0, _outputFrames * 8);

  final _ChannelState _stateL = _ChannelState();
  final _ChannelState _stateR = _ChannelState();

  late final double _b0 = _f32(0.206572083826147);
  late final double _b1 = _f32(0.413144167652294);
  late final double _b2 = _f32(0.206572083826147);
  late final double _a1 = _f32(-0.369527377351241);
  late final double _a2 = _f32(0.195815712655833);

  late final double _threshold = _f32(0.25);
  late final double _knee = _f32(0.1);
  late final double _ratioReciprocal = _f32(0.25);
  late final double _attack = _f32(0.9);
  late final double _release = _f32(0.9995);
  late final double _half = _f32(_knee * 0.5);
  late final double _low = _f32(_threshold - _half);
  late final double _high = _f32(_threshold + _half);

  double _f32(double v) {
    _f32Buf[0] = v;
    return _f32Buf[0];
  }

  double _compressorGain(double envelope) {
    if (envelope <= _low) return 1.0;

    final over = _f32(envelope - _threshold);
    final target = _f32(_threshold + _f32(over * _ratioReciprocal));
    final hardGain = _f32(target / envelope);
    if (envelope >= _high) return hardGain;

    final t = _f32(_f32(envelope - _low) / _knee);
    final mix = _f32(t * t);
    final effective = _f32(envelope + _f32(mix * _f32(target - envelope)));
    return _f32(effective / envelope);
  }

  void _convolveSample(
    double compressed,
    Float32List output,
    int outIdx,
    _ChannelState state,
  ) {
    state.history[state.cursor] = compressed;
    var sum = 0.0;
    var histIdx = state.cursor;
    for (var tap = 0; tap < _irLength; tap++) {
      sum = _f32(sum + _f32(state.history[histIdx] * _ir[tap]));
      histIdx = histIdx == 0 ? _irLength - 1 : histIdx - 1;
    }
    output[outIdx] = sum;
    state.cursor++;
    if (state.cursor == _irLength) state.cursor = 0;
  }

  void _processBlock(
    Float32List input,
    int offset,
    int frames,
    Float32List output,
    _ChannelState state,
  ) {
    for (var i = 0; i < frames; i++) {
      final sample = input[offset + i];
      final filtered = _f32(_f32(_b0 * sample) + state.z1);
      state.z1 = _f32(_f32(_f32(_b1 * sample) - _f32(_a1 * filtered)) + state.z2);
      state.z2 = _f32(_f32(_b2 * sample) - _f32(_a2 * filtered));

      final magnitude = filtered < 0.0 ? -filtered : (filtered == 0.0 ? 0.0 : filtered);
      final coefficient = magnitude > state.envelope ? _attack : _release;
      state.envelope = _f32(
        _f32(coefficient * state.envelope) +
            _f32(_f32(1.0 - coefficient) * magnitude),
      );

      final gain = _compressorGain(state.envelope);
      _convolveSample(_f32(filtered * gain), output, offset + i, state);
    }
  }

  /// The staged array the kernel writes its four counters and the digest to.
  static Uint32List _results = Uint32List(0);

  /// Allocates the array the kernel writes its counters and the digest to.
  /// The harness calls this once, before timing, the way a linear-memory
  /// module has that block laid out in its memory. The kernel has no input
  /// array (it generates the fixture itself on every call), so nothing is
  /// copied in, and nothing of the argument is used: the block always holds
  /// [_resultWords] entries.
  @JSExport('stage_audio_dsp')
  void stageAudioDsp(JSUint32Array resultsJs) {
    _results = Uint32List(_resultWords);
  }

  /// Copies the counters and the digest of the last run to the caller, for
  /// the output check.
  @JSExport('read_audio_dsp_out')
  void readAudioDspOut(JSUint32Array resultsJs) {
    final results = _results;
    resultsJs.toDart.setRange(0, results.length, results);
  }

  /// Stages, runs and reads back in one call, for callers that pass their
  /// array along. Nothing times it.
  @JSExport('audio_dsp')
  int audioDsp(JSUint32Array resultsJs) {
    stageAudioDsp(resultsJs);
    final fnv = audioDspStaged();
    readAudioDspOut(resultsJs);
    return fnv;
  }

  /// The timed kernel, on the staged counter block. It regenerates its input
  /// and resets its state on every call, so nothing is restored.
  @JSExport('audio_dsp_staged')
  int audioDspStaged() {
    final results = _results;
    var blockInvocations = 0;
    var stateCarryBoundaries = 0;
    var tailFlushInvocations = 0;
    var tailFlushFrames = 0;

    // 1. Generate fixture
    _leftIn[0] = 1.0;
    _rightIn[0] = -0.75;
    for (var i = 1; i < _frames; i++) {
      if (i < 12000) {
        _leftIn[i] = 0.10000000149011612;
        _rightIn[i] = -0.07500000298023224;
      } else if (i < 24000) {
        _leftIn[i] = 0.25;
        _rightIn[i] = -0.1875;
      } else if (i < 36000) {
        _leftIn[i] = 0.30000001192092896;
        _rightIn[i] = -0.22499999403953552;
      } else {
        _leftIn[i] = -0.20000000298023224;
        _rightIn[i] = 0.15000000596046448;
      }
    }

    // 2. Process Left
    _stateL.reset();
    var blocks = 0;
    for (var offset = 0; offset < _frames; offset += _blockFrames) {
      var frames = _frames - offset;
      if (frames > _blockFrames) frames = _blockFrames;
      if (blocks > 0) stateCarryBoundaries++;
      _processBlock(_leftIn, offset, frames, _leftOut, _stateL);
      blocks++;
      blockInvocations++;
    }
    for (var tail = 0; tail < _irLength - 1; tail++) {
      _convolveSample(0.0, _leftOut, _frames + tail, _stateL);
    }
    tailFlushInvocations++;
    tailFlushFrames += _irLength - 1;

    // 3. Process Right
    _stateR.reset();
    blocks = 0;
    for (var offset = 0; offset < _frames; offset += _blockFrames) {
      var frames = _frames - offset;
      if (frames > _blockFrames) frames = _blockFrames;
      if (blocks > 0) stateCarryBoundaries++;
      _processBlock(_rightIn, offset, frames, _rightOut, _stateR);
      blocks++;
      blockInvocations++;
    }
    for (var tail = 0; tail < _irLength - 1; tail++) {
      _convolveSample(0.0, _rightOut, _frames + tail, _stateR);
    }
    tailFlushInvocations++;
    tailFlushFrames += _irLength - 1;

    // 4. Interleave & write to _outMem (normalize -0.0 to +0.0)
    for (var i = 0; i < _outputFrames; i++) {
      var l = _leftOut[i];
      if (l == 0.0) l = 0.0;
      var r = _rightOut[i];
      if (r == 0.0) r = 0.0;
      _outMem[i * 2] = l;
      _outMem[i * 2 + 1] = r;
    }

    // 5. Compute FNV-1a over little-endian f32 output bytes
    var fnv = 0x811c9dc5;
    final byteLen = _outputFrames * 8;
    for (var i = 0; i < byteLen; i++) {
      fnv = ((fnv ^ _outBytes[i]) * 0x01000193) & _u32;
    }

    results[0] = blockInvocations;
    results[1] = stateCarryBoundaries;
    results[2] = tailFlushInvocations;
    results[3] = tailFlushFrames;
    results[4] = fnv;
    return fnv;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(AudioDspKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
