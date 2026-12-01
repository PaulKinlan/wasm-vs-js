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

	inBuf  [maxActions * 16]byte
	cmdBuf [maxActions * 16]byte
	state  [stateBytes]byte
}

var (
	uint8ArrayCtor js.Value
	engine         todoEngine
)

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func (e *todoEngine) apply(opcode, id, value, focus int32, outOff int) bool {
	if uint32(id) >= todoCount || uint32(focus) > 1 {
		return false
	}
	switch opcode {
	case 1: // ADD
		if e.state[id]&1 != 0 {
			return false
		}
		e.state[id] = 1
		e.state[100+id] = 0
		e.adds++
		e.stateWrites += 2
	case 2: // TOGGLE
		if e.state[id]&1 == 0 {
			return false
		}
		e.state[id] ^= 2
		e.toggles++
		e.stateWrites++
	case 3: // FILTER
		if uint32(value) > 2 {
			return false
		}
		e.state[200] = byte(value)
		e.filters++
		e.stateWrites++
	case 4: // EDIT
		if e.state[id]&1 == 0 || value != 1 {
			return false
		}
		e.state[100+id] = byte(value)
		e.edits++
		e.stateWrites++
	case 5: // REMOVE
		if e.state[id]&1 == 0 {
			return false
		}
		e.state[id] = 0
		e.removes++
		e.stateWrites++
	default:
		return false
	}
	binary.LittleEndian.PutUint32(e.cmdBuf[outOff:outOff+4], uint32(opcode))
	binary.LittleEndian.PutUint32(e.cmdBuf[outOff+4:outOff+8], uint32(id))
	binary.LittleEndian.PutUint32(e.cmdBuf[outOff+8:outOff+12], uint32(value))
	binary.LittleEndian.PutUint32(e.cmdBuf[outOff+12:outOff+16], uint32(focus))
	e.actions++
	e.commandsEmitted++
	return true
}

func (e *todoEngine) run(inputJs js.Value, count int, commandsJs, stateJs js.Value) int {
	if count < 0 || count > maxActions {
		return -1
	}
	byteLen := count * 16
	if byteLen > 0 {
		js.CopyBytesToGo(e.inBuf[:byteLen], asUint8Array(inputJs))
	}
	e.actions = 0
	e.adds = 0
	e.toggles = 0
	e.filters = 0
	e.removes = 0
	e.edits = 0
	e.stateWrites = 0
	e.commandsEmitted = 0
	e.state = [stateBytes]byte{}

	for i := 0; i < count; i++ {
		base := i * 16
		opcode := int32(binary.LittleEndian.Uint32(e.inBuf[base : base+4]))
		id := int32(binary.LittleEndian.Uint32(e.inBuf[base+4 : base+8]))
		value := int32(binary.LittleEndian.Uint32(e.inBuf[base+8 : base+12]))
		focus := int32(binary.LittleEndian.Uint32(e.inBuf[base+12 : base+16]))
		if !e.apply(opcode, id, value, focus, base) {
			return -1
		}
	}

	if byteLen > 0 {
		js.CopyBytesToJS(asUint8Array(commandsJs), e.cmdBuf[:byteLen])
	}
	js.CopyBytesToJS(asUint8Array(stateJs), e.state[:])
	return count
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
	register(obj, "run", func(this js.Value, args []js.Value) any {
		return engine.run(args[0], args[1].Int(), args[2], args[3])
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
