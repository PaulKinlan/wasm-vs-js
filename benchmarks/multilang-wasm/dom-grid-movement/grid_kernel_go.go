//go:build js && wasm

// dom-grid-movement Go / Wasm (Bundled GC) Track A kernel — exact mirror of
// grid_kernel.c & grid_kernel.dart.
//
// Generates the frozen 3,600-action trace from seed 0xc001d00d, simulates 128
// entities moving on a 64x64 grid with collision checks, writes [totalMoves,
// collisions, finalPosSum] into `resultsJs`, and returns finalPosSum
// (oracle: moves=2869, collisions=731, finalPosSum=33583).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	gridW        = 64
	gridH        = 64
	gridEntities = 128
	gridActions  = 3600
)

var uint8ArrayCtor = js.Global().Get("Uint8Array")

func asUint8Array(v js.Value) js.Value {
	if v.InstanceOf(uint8ArrayCtor) {
		return v
	}
	buf := v.Get("buffer")
	if buf.IsUndefined() {
		return uint8ArrayCtor.New(v)
	}
	return uint8ArrayCtor.New(buf, v.Get("byteOffset"), v.Get("byteLength"))
}

func copyU32ToJS(dst js.Value, src []uint32) {
	if len(src) == 0 {
		return
	}
	u8 := asUint8Array(dst)
	if u8.Get("byteLength").Int() == 0 {
		return
	}
	srcBytes := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
	js.CopyBytesToJS(u8, srcBytes)
}

type gridMovementKernels struct {
	coords    [gridEntities * 2]int32
	actionBuf [gridActions]uint32
	results   [3]uint32
	seed      uint32
}

func (k *gridMovementKernels) nextRand() uint32 {
	k.seed ^= k.seed << 13
	k.seed ^= uint32(int32(k.seed) >> 17)
	k.seed ^= k.seed << 5
	return k.seed
}

func (k *gridMovementKernels) generateActions() {
	k.seed = 0xc001d00d
	for i := 0; i < gridActions; i++ {
		r := k.nextRand()
		r2 := k.nextRand()
		entity := (r >> 25) & 0x7f
		dir := (r2 >> 30) & 3
		k.actionBuf[i] = (dir << 8) | entity
	}
}

var globalKernel = &gridMovementKernels{}

func (k *gridMovementKernels) runGridTrace() uint32 {
	for i := int32(0); i < gridEntities; i++ {
		k.coords[i*2] = (i * 3) % gridW
		k.coords[i*2+1] = (i * 3) / gridW
	}
	k.generateActions()

	var totalMoves uint32
	var collisions uint32
	for a := 0; a < gridActions; a++ {
		packed := k.actionBuf[a]
		entityID := int(packed & 0xff)
		dir := (packed >> 8) & 0xff
		newX := k.coords[entityID*2]
		newY := k.coords[entityID*2+1]
		switch dir {
		case 0:
			if newY > 0 {
				newY--
			}
		case 1:
			if newY < gridH-1 {
				newY++
			}
		case 2:
			if newX > 0 {
				newX--
			}
		case 3:
			if newX < gridW-1 {
				newX++
			}
		}
		occupied := false
		for j := 0; j < gridEntities; j++ {
			if j == entityID {
				continue
			}
			if k.coords[j*2] == newX && k.coords[j*2+1] == newY {
				occupied = true
				collisions++
				break
			}
		}
		if !occupied {
			k.coords[entityID*2] = newX
			k.coords[entityID*2+1] = newY
			totalMoves++
		}
	}

	var finalPosSum uint32
	for i := 0; i < gridEntities; i++ {
		finalPosSum += uint32(k.coords[i*2] + k.coords[i*2+1]*gridW)
	}
	k.results[0] = totalMoves
	k.results[1] = collisions
	k.results[2] = finalPosSum
	return finalPosSum
}

//go:wasmexport grid_trace_staged
func gridTraceStaged() uint32 {
	return globalKernel.runGridTrace()
}

//go:wasmexport grid_trace_out
func gridTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func stageGridTrace(_ js.Value, _ []js.Value) any {
	return nil
}

func (k *gridMovementKernels) gridTrace(_ js.Value, args []js.Value) any {
	finalPosSum := k.runGridTrace()
	copyU32ToJS(args[0], k.results[:])
	return finalPosSum
}

func main() {
	done := make(chan struct{})
	var closeOnce sync.Once

	stageFn := js.FuncOf(stageGridTrace)
	legacyFn := js.FuncOf(globalKernel.gridTrace)
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_grid_trace", stageFn)
	obj.Set("grid_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
