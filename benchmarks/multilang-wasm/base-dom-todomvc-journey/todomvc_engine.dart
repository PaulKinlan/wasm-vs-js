// TodoMVC 100-item state machine Dart WasmGC kernel — exact mirror of the C
// todomvc_engine.c / engine.js: same validation guards, same counters, same
// typed-command emission. Input is the frozen 150-action trace (4 i32 fields
// per action, little-endian), copied into a Dart list before timing
// (stage_run), as the linear-memory variants run on a copy in their memory;
// commands and the flags/versions/filter state are written to Dart lists and
// read back with read_run_out.

import 'dart:js_interop';
import 'dart:typed_data';

const TODO_COUNT = 100;

@JSExport()
class TodoEngineKernels {
  // The counters are static, as the statics of todomvc_engine.c, so that the
  // kernel code below can be static too.
  static int actions = 0;
  static int adds = 0;
  static int toggles = 0;
  static int filters = 0;
  static int removes = 0;
  static int edits = 0;
  static int stateWrites = 0;
  static int commandsEmitted = 0;

  // The staged trace, and the lists the kernel writes.
  static Uint8List _input = Uint8List(0);
  static int _count = 0;
  static Uint8List _commands = Uint8List(0);
  static Uint8List _state = Uint8List(0);

  /// Copies the trace into a Dart list and allocates the command and state
  /// lists. The harness calls this once, before timing, the way it writes the
  /// trace into a linear-memory module and lays out that module's command and
  /// state regions. Of the commands and state arguments only the lengths are
  /// used.
  @JSExport('stage_run')
  void stageRun(
    JSUint8Array inputJs,
    int count,
    JSUint8Array commandsJs,
    JSUint8Array stateJs,
  ) {
    final input = inputJs.toDart;
    _input = Uint8List(input.length)..setRange(0, input.length, input);
    _count = count;
    _commands = Uint8List(commandsJs.toDart.length);
    _state = Uint8List(stateJs.toDart.length);
  }

  /// The timed kernel: runs the staged trace. The kernel does not modify its
  /// input and clears the state itself, so nothing is restored.
  @JSExport('run_staged')
  int runStaged() {
    final input = _input;
    final count = _count;
    final commands = _commands;
    final state = _state;
    return _run(input, count, commands, state);
  }

  /// Copies the commands and the state of the last run to the caller, for
  /// the output check.
  @JSExport('read_run_out')
  void readRunOut(JSUint8Array commandsJs, JSUint8Array stateJs) {
    commandsJs.toDart.setRange(0, _commands.length, _commands);
    stateJs.toDart.setRange(0, _state.length, _state);
  }

  /// Stages, runs and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('run')
  int run(
    JSUint8Array inputJs,
    int count,
    JSUint8Array commandsJs,
    JSUint8Array stateJs,
  ) {
    stageRun(inputJs, count, commandsJs, stateJs);
    final ret = runStaged();
    readRunOut(commandsJs, stateJs);
    return ret;
  }

  static bool _alive(Uint8List state, int id) => (state[id] & 1) != 0;

  static bool _apply(Uint8List state, int opcode, int id, int value, int focus, ByteData out, int outOff) {
    if (id >= TODO_COUNT || focus > 1) return false;
    if (opcode == 1) {
      // ADD
      if (_alive(state, id)) return false;
      state[id] = 1;
      state[100 + id] = 0;
      adds++;
      stateWrites += 2;
    } else if (opcode == 2) {
      // TOGGLE
      if (!_alive(state, id)) return false;
      state[id] ^= 2;
      toggles++;
      stateWrites++;
    } else if (opcode == 3) {
      // FILTER
      if (value > 2) return false;
      state[200] = value;
      filters++;
      stateWrites++;
    } else if (opcode == 4) {
      // EDIT
      if (!_alive(state, id) || value != 1) return false;
      state[100 + id] = value;
      edits++;
      stateWrites++;
    } else if (opcode == 5) {
      // REMOVE
      if (!_alive(state, id)) return false;
      state[id] = 0;
      removes++;
      stateWrites++;
    } else {
      return false;
    }
    out.setInt32(outOff, opcode, Endian.little);
    out.setInt32(outOff + 4, id, Endian.little);
    out.setInt32(outOff + 8, value, Endian.little);
    out.setInt32(outOff + 12, focus, Endian.little);
    actions++;
    commandsEmitted++;
    return true;
  }

  static int _run(Uint8List input, int count, Uint8List commands, Uint8List state) {
    if (count > 150) return -1;
    final inputData = ByteData.sublistView(input);
    final outData = ByteData.sublistView(commands);
    actions = adds = toggles = filters = removes = edits = 0;
    stateWrites = commandsEmitted = 0;
    for (var i = 0; i < 201; i++) {
      state[i] = 0;
    }
    for (var i = 0; i < count; i++) {
      final base = i * 16;
      final ok = _apply(
        state,
        inputData.getInt32(base, Endian.little),
        inputData.getInt32(base + 4, Endian.little),
        inputData.getInt32(base + 8, Endian.little),
        inputData.getInt32(base + 12, Endian.little),
        outData,
        base,
      );
      if (!ok) return -1;
    }
    return count;
  }

  @JSExport('counter_actions')
  int getCounterActions() => actions;
  @JSExport('counter_adds')
  int getCounterAdds() => adds;
  @JSExport('counter_toggles')
  int getCounterToggles() => toggles;
  @JSExport('counter_filters')
  int getCounterFilters() => filters;
  @JSExport('counter_removes')
  int getCounterRemoves() => removes;
  @JSExport('counter_edits')
  int getCounterEdits() => edits;
  @JSExport('counter_state_writes')
  int getCounterStateWrites() => stateWrites;
  @JSExport('counter_commands_emitted')
  int getCounterCommandsEmitted() => commandsEmitted;
}

void main() {
  dartKernels = createJSInteropWrapper(TodoEngineKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
