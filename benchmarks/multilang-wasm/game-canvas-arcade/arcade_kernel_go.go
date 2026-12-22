//go:build js && wasm

// game-canvas-arcade Go / Wasm (Track A) kernel — exact mirror of
// arcade_kernel.dart and arcade_kernel.c.
//
// Replays the 3,600-frame deterministic canvas arcade loop over the frozen
// 14,424-byte fixture (game-canvas-arcade-v1.bin) and writes the same four
// digests and four counters into a caller-owned Uint32Array.

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	arcadeFixtureBytes = 14424
	arcadeFrames       = 3600
)

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

type arcadeKernel struct {
	fixture    [arcadeFixtureBytes]byte
	fixtureLen int
	results    [8]uint32
}

var globalKernel = &arcadeKernel{}

func (k *arcadeKernel) read32(at int) uint32 {
	b := k.fixture[at : at+4]
	return uint32(b[0]) | (uint32(b[1]) << 8) | (uint32(b[2]) << 16) | (uint32(b[3]) << 24)
}

func arcadeMix(h, v uint32) uint32 {
	return (h ^ v) * 16777619
}

func (k *arcadeKernel) stageArcadeTrace(this js.Value, args []js.Value) any {
	fixtureJs := args[0]
	k.fixtureLen = args[2].Int()
	if k.fixtureLen == arcadeFixtureBytes {
		js.CopyBytesToGo(k.fixture[:], fixtureJs)
	}
	return nil
}

func (k *arcadeKernel) runArcadeTrace() int32 {
	if k.fixtureLen != arcadeFixtureBytes {
		return 1
	}
	if k.read32(0) != arcadeFrames {
		return 2
	}

	var state uint32 = 0x54a1c9e7
	var draw uint32 = 0x9e3779b9
	var audio uint32 = 0x243f6a88
	var x int32 = 640
	var y int32 = 600
	var score uint32
	var lives uint32 = 3
	var entityUpdates uint32
	var collisionTests uint32
	var drawCommands uint32
	var audioEvents uint32

	for frame := uint32(0); frame < arcadeFrames; frame++ {
		control := k.read32(24 + int(frame)*4)
		var dx int32
		if (control & 1) != 0 {
			dx -= 7
		}
		if (control & 2) != 0 {
			dx += 7
		}
		x = (x + dx + 1280) % 1280

		var dy int32
		if (control & 4) != 0 {
			dy -= 5
		}
		if (control & 8) != 0 {
			dy += 5
		}
		y += dy
		if y < 0 {
			y = 0
		}
		if y > 719 {
			y = 719
		}

		active := uint32(32) + ((control >> 8) & 31)
		draw = arcadeMix(arcadeMix(arcadeMix(draw, 0), frame), 0x050002d0)
		drawCommands++

		for entity := uint32(0); entity < active; entity++ {
			state = arcadeMix(state, frame*131+entity*17+control)
			entityUpdates++
			state = arcadeMix(state, uint32(x)+uint32(y)+entity)
			collisionTests++
			draw = arcadeMix(arcadeMix(arcadeMix(arcadeMix(draw, 2), frame), entity), state)
			drawCommands++
			if (state & 2047) == 0 {
				score += 10
				audio = arcadeMix(arcadeMix(arcadeMix(audio, 1), frame), entity)
				audioEvents++
			}
		}

		draw = arcadeMix(arcadeMix(arcadeMix(arcadeMix(draw, 1), frame), uint32(x)), uint32(y))
		draw = arcadeMix(arcadeMix(arcadeMix(draw, 3), score), lives)
		drawCommands += 2

		if (control&0xff00) == 0xff00 && lives > 0 {
			lives--
			audio = arcadeMix(arcadeMix(arcadeMix(audio, 2), frame), lives)
			audioEvents++
		}
		state = arcadeMix(state, uint32(x)^(uint32(y)<<11)^score^lives)
	}

	semantic := arcadeMix(arcadeMix(state, draw), audio)
	k.results[0] = semantic
	k.results[1] = state
	k.results[2] = draw
	k.results[3] = audio
	k.results[4] = entityUpdates
	k.results[5] = collisionTests
	k.results[6] = drawCommands
	k.results[7] = audioEvents
	return 0
}

//go:wasmexport arcade_trace_staged
func arcadeTraceStaged() int32 {
	return globalKernel.runArcadeTrace()
}

//go:wasmexport arcade_trace_out
func arcadeTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func (k *arcadeKernel) arcadeTrace(this js.Value, args []js.Value) any {
	k.stageArcadeTrace(this, args)
	status := k.runArcadeTrace()
	if status != 0 {
		return int(status)
	}
	resBytes := unsafe.Slice((*byte)(unsafe.Pointer(&k.results[0])), len(k.results)*4)
	js.CopyBytesToJS(asUint8Array(args[1]), resBytes)
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	stageFn := js.FuncOf(globalKernel.stageArcadeTrace)
	legacyFn := js.FuncOf(globalKernel.arcadeTrace)
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_arcade_trace", stageFn)
	obj.Set("arcade_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
