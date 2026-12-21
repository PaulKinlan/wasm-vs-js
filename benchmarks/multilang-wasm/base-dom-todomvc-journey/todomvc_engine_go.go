//go:build js && wasm

// TodoMVC 100-item state machine Go (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of todomvc_engine.c / todomvc_engine.dart / engine.js.
package main

import (
	"encoding/binary"
	"syscall/js"
)

const (
	todoCount  = 100
	maxActions = 150
	stateBytes = 201
)

type todoEngine struct {
	actions         int
	adds            int
	toggles         int
	filters         int
	removes         int
	edits           int
	stateWrites     int
	commandsEmitted int
}

var (
	uint8ArrayCtor js.Value

	// The counters the entry points work on, as the statics of
	// todomvc_engine.c.
	engine todoEngine

	// The staged trace, and the arrays the kernel writes.
	runInput    []byte
	runCount    int
	runCommands []byte
	runState    = make([]byte, stateBytes)
)

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

// apply is the kernel's apply, a mirror of todomvc_engine.c: it validates,
// mutates the state, counts and emits the command at outOff.
func (e *todoEngine) apply(state []byte, opcode, id, value, focus int32, commands []byte, outOff int) bool {
	if uint32(id) >= todoCount || uint32(focus) > 1 {
		return false
	}
	switch opcode {
	case 1: // ADD
		if state[id]&1 != 0 {
			return false
		}
		state[id] = 1
		state[100+id] = 0
		e.adds++
		e.stateWrites += 2
	case 2: // TOGGLE
		if state[id]&1 == 0 {
			return false
		}
		state[id] ^= 2
		e.toggles++
		e.stateWrites++
	case 3: // FILTER
		if uint32(value) > 2 {
			return false
		}
		state[200] = byte(value)
		e.filters++
		e.stateWrites++
	case 4: // EDIT
		if state[id]&1 == 0 || value != 1 {
			return false
		}
		state[100+id] = byte(value)
		e.edits++
		e.stateWrites++
	case 5: // REMOVE
		if state[id]&1 == 0 {
			return false
		}
		state[id] = 0
		e.removes++
		e.stateWrites++
	default:
		return false
	}
	binary.LittleEndian.PutUint32(commands[outOff:outOff+4], uint32(opcode))
	binary.LittleEndian.PutUint32(commands[outOff+4:outOff+8], uint32(id))
	binary.LittleEndian.PutUint32(commands[outOff+8:outOff+12], uint32(value))
	binary.LittleEndian.PutUint32(commands[outOff+12:outOff+16], uint32(focus))
	e.actions++
	e.commandsEmitted++
	return true
}

// run is the kernel, a mirror of todomvc_engine.c: the slices are the input,
// command and state pointers.
func (e *todoEngine) run(count int, input, commands, state []byte) int {
	if count < 0 || count > maxActions {
		return -1
	}
	e.actions = 0
	e.adds = 0
	e.toggles = 0
	e.filters = 0
	e.removes = 0
	e.edits = 0
	e.stateWrites = 0
	e.commandsEmitted = 0
	clear(state[:stateBytes])

	for i := 0; i < count; i++ {
		base := i * 16
		opcode := int32(binary.LittleEndian.Uint32(input[base : base+4]))
		id := int32(binary.LittleEndian.Uint32(input[base+4 : base+8]))
		value := int32(binary.LittleEndian.Uint32(input[base+8 : base+12]))
		focus := int32(binary.LittleEndian.Uint32(input[base+12 : base+16]))
		if !e.apply(state, opcode, id, value, focus, commands, base) {
			return -1
		}
	}
	return count
}

// stageRun copies the trace into Go memory and allocates the command and
// state arrays. The harness calls it once, before timing, the way it writes
// the trace into a linear-memory module and lays out that module's command
// and state regions. The commands and state arguments are not read: the
// kernel emits 16 command bytes per action and stateBytes state bytes. A
// count the kernel rejects stages no trace.
func stageRun(inputJs js.Value, count int, _ js.Value, _ js.Value) {
	byteLen := 0
	if count >= 0 && count <= maxActions {
		byteLen = count * 16
	}
	runInput = make([]byte, byteLen)
	runCount = count
	runCommands = make([]byte, byteLen)
	runState = make([]byte, stateBytes)
	if byteLen > 0 {
		js.CopyBytesToGo(runInput, asUint8Array(inputJs))
	}
}

// runStaged is the timed entry point: the kernel on the staged trace. It is
// a Wasm export, which the page calls directly, like a C export. A function
// published through js.FuncOf is dispatched through wasm_exec.js and the Go
// scheduler on every call; only the entry points that run once go that way.
// The kernel does not modify its input and clears the state itself, so
// nothing is restored.
//
//go:wasmexport run_staged
func runStaged() int32 {
	return int32(engine.run(runCount, runInput, runCommands, runState))
}

// readRunOut copies the commands and the state of the last run to the
// caller, for the output check.
func readRunOut(commandsJs, stateJs js.Value) {
	if len(runCommands) > 0 {
		js.CopyBytesToJS(asUint8Array(commandsJs), runCommands)
	}
	js.CopyBytesToJS(asUint8Array(stateJs), runState)
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	var funcs []js.Func
	register := func(obj js.Value, name string, fn func(this js.Value, args []js.Value) any) {
		f := js.FuncOf(fn)
		funcs = append(funcs, f)
		obj.Set(name, f)
	}

	obj := js.Global().Get("Object").New()
	// run stages, runs and reads back in one call, for callers that pass
	// their arrays along. Nothing times it.
	register(obj, "run", func(this js.Value, args []js.Value) any {
		stageRun(args[0], args[1].Int(), args[2], args[3])
		ret := runStaged()
		readRunOut(args[2], args[3])
		return ret
	})
	register(obj, "stage_run", func(this js.Value, args []js.Value) any {
		stageRun(args[0], args[1].Int(), args[2], args[3])
		return nil
	})
	register(obj, "read_run_out", func(this js.Value, args []js.Value) any {
		readRunOut(args[0], args[1])
		return nil
	})
	register(obj, "counter_actions", func(this js.Value, args []js.Value) any { return engine.actions })
	register(obj, "counter_adds", func(this js.Value, args []js.Value) any { return engine.adds })
	register(obj, "counter_toggles", func(this js.Value, args []js.Value) any { return engine.toggles })
	register(obj, "counter_filters", func(this js.Value, args []js.Value) any { return engine.filters })
	register(obj, "counter_removes", func(this js.Value, args []js.Value) any { return engine.removes })
	register(obj, "counter_edits", func(this js.Value, args []js.Value) any { return engine.edits })
	register(obj, "counter_state_writes", func(this js.Value, args []js.Value) any { return engine.stateWrites })
	register(obj, "counter_commands_emitted", func(this js.Value, args []js.Value) any { return engine.commandsEmitted })

	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !closed {
			closed = true
			close(done)
		}
		return nil
	})
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	for _, f := range funcs {
		f.Release()
	}
	disposeFn.Release()
}
