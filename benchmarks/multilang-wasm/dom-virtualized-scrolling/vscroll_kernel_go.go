//go:build js && wasm

// Virtualized DOM Scrolling Go / Wasm (Track A) kernel — exact mirror of
// vscroll_kernel.dart, vscroll_kernel.c, and engine.js.

package main

import (
	"syscall/js"
	"unsafe"
)

const vscrollRowCount = 100000

var (
	uint8ArrayCtor js.Value

	// The staged input, and the array the kernel writes.
	vscrollPrefix     []float64
	vscrollActions    []uint32
	vscrollActionsLen int
	vscrollResults    []uint32
)

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func f64AsBytes(s []float64) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*8)
}

func u32AsBytes(s []uint32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
}

// stageVscrollTrace copies the prefix sums and the packed actions into Go
// memory and allocates the result array. The harness calls it once, before
// timing, the way it writes the two inputs into a linear-memory module, whose
// result buffer is laid out in its memory. The result argument is not used;
// the result array holds three words per action.
func stageVscrollTrace(prefixJs, actionsJs js.Value, actionsLen int, _ js.Value) {
	prefixLen := prefixJs.Length()
	if prefixLen < 0 {
		prefixLen = 0
	}
	vscrollPrefix = make([]float64, prefixLen)
	if prefixLen > 0 {
		js.CopyBytesToGo(f64AsBytes(vscrollPrefix), asUint8Array(prefixJs))
	}

	if actionsLen < 0 {
		actionsLen = 0
	}
	vscrollActionsLen = actionsLen
	vscrollActions = make([]uint32, actionsLen*2)
	if actionsLen > 0 {
		js.CopyBytesToGo(u32AsBytes(vscrollActions), asUint8Array(actionsJs))
	}
	vscrollResults = make([]uint32, actionsLen*3)
}

// vscrollTraceStaged is the timed entry point: the kernel on the staged data.
// It is a Wasm export, which the page calls directly, like a C export. A
// function published through js.FuncOf is dispatched through wasm_exec.js and
// the Go scheduler on every call; only the entry points that run once go
// that way. The kernel does not modify its inputs, so nothing is restored.
//
//go:wasmexport vscroll_trace_staged
func vscrollTraceStaged() uint32 {
	return vscrollTrace(vscrollPrefix, vscrollActions, vscrollActionsLen, vscrollResults)
}

// readVscrollTraceOut copies the windows of the last run to the caller, for
// the output check.
func readVscrollTraceOut(resultsJs js.Value) {
	if len(vscrollResults) > 0 {
		js.CopyBytesToJS(asUint8Array(resultsJs), u32AsBytes(vscrollResults))
	}
}

// vscrollTrace is the kernel, a mirror of vscroll_kernel.c.
func vscrollTrace(prefix []float64, actions []uint32, actionsLen int, results []uint32) uint32 {
	prefixLen := len(prefix)
	rowCount := vscrollRowCount
	if prefixLen < rowCount {
		rowCount = prefixLen
	}

	var totalVisible uint32
	for a := 0; a < actionsLen; a++ {
		scrollTop := float64(actions[a<<1])
		viewportHeight := float64(actions[(a<<1)|1])

		lo := 0
		hi := rowCount - 1
		startIndex := 0
		for lo <= hi {
			mid := (lo + hi) >> 1
			if prefix[mid] <= scrollTop {
				startIndex = mid
				lo = mid + 1
			} else {
				hi = mid - 1
			}
		}

		endIndex := startIndex
		scrollBottom := scrollTop + viewportHeight
		for endIndex < rowCount && prefix[endIndex] < scrollBottom {
			endIndex++
		}

		visibleCount := endIndex - startIndex
		if visibleCount < 1 {
			visibleCount = 1
		}

		outBase := a * 3
		results[outBase] = uint32(startIndex)
		results[outBase+1] = uint32(endIndex)
		results[outBase+2] = uint32(visibleCount)
		totalVisible += uint32(visibleCount)
	}
	return totalVisible
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	// vscroll_trace stages, runs and reads back in one call, for callers that
	// pass their arrays along. Nothing times it.
	traceFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageVscrollTrace(args[0], args[1], args[2].Int(), args[3])
		totalVisible := vscrollTraceStaged()
		readVscrollTraceOut(args[3])
		return totalVisible
	})
	stageTraceFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageVscrollTrace(args[0], args[1], args[2].Int(), args[3])
		return nil
	})
	readTraceOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readVscrollTraceOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("vscroll_trace", traceFn)
	obj.Set("stage_vscroll_trace", stageTraceFn)
	obj.Set("read_vscroll_trace_out", readTraceOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	traceFn.Release()
	stageTraceFn.Release()
	readTraceOutFn.Release()
	disposeFn.Release()
}
