//go:build js && wasm

// Virtualized DOM Scrolling Go / Wasm (Track A) kernel — exact mirror of
// vscroll_kernel.dart, vscroll_kernel.c, and engine.js.

package main

import (
	"syscall/js"
	"unsafe"
)

const vscrollRowCount = 100000

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

type vscrollKernel struct {
	prefix  []float64
	actions []uint32
	results []uint32
}

func (k *vscrollKernel) vscrollTrace(this js.Value, args []js.Value) any {
	prefixJs := args[0]
	actionsJs := args[1]
	actionsLen := args[2].Int()
	resultsJs := args[3]

	prefixLen := prefixJs.Length()
	if prefixLen > len(k.prefix) {
		k.prefix = make([]float64, prefixLen)
	}
	if prefixLen > 0 {
		prefixBytes := unsafe.Slice((*byte)(unsafe.Pointer(&k.prefix[0])), prefixLen*8)
		js.CopyBytesToGo(prefixBytes, asUint8Array(prefixJs))
	}

	if actionsLen <= 0 {
		return uint32(0)
	}

	actionWords := actionsLen * 2
	if actionWords > len(k.actions) {
		k.actions = make([]uint32, actionWords)
	}
	actionBytes := unsafe.Slice((*byte)(unsafe.Pointer(&k.actions[0])), actionWords*4)
	js.CopyBytesToGo(actionBytes, asUint8Array(actionsJs))

	resultWords := actionsLen * 3
	if resultWords > len(k.results) {
		k.results = make([]uint32, resultWords)
	}

	prefix := k.prefix
	actions := k.actions
	results := k.results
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

	resultBytes := unsafe.Slice((*byte)(unsafe.Pointer(&results[0])), resultWords*4)
	js.CopyBytesToJS(asUint8Array(resultsJs), resultBytes)
	return totalVisible
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	kernel := &vscrollKernel{
		prefix:  make([]float64, vscrollRowCount+1),
		actions: make([]uint32, 2048*2),
		results: make([]uint32, 2048*3),
	}
	obj := js.Global().Get("Object").New()
	obj.Set("vscroll_trace", js.FuncOf(kernel.vscrollTrace))
	obj.Set("__dispose", js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
