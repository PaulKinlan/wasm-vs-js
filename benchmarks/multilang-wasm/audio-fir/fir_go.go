//go:build js && wasm

// audio-fir Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror of fir.c /
// fir.dart direct convolution: output[i+j] += input[i] * taps[j] in strict f32.
//
// The harness calls stage_fir(...) once and times fir_staged(): the kernel
// runs on Go slices the input and the taps were copied into before timing, as
// the linear-memory C/C++/Rust variants run on a copy in their memory.
package main

import (
	"syscall/js"
	"unsafe"
)

var (
	uint8ArrayCtor js.Value

	// The staged input, taps and lengths, and the array the output goes to.
	firInput    []float32
	firTaps     []float32
	firOutput   []float32
	firInputLen int
	firTapsLen  int
)

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func f32AsBytes(s []float32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
}

// stageFir copies the input and the taps into Go memory and allocates the
// output. The harness calls it once, before timing, the way it writes the
// input and the taps into a linear-memory module. The output array in the
// argument list is not read or written here.
func stageFir(inputJs, tapsJs, outputJs js.Value, inputLen, tapsLen int) {
	if inputLen <= 0 || tapsLen <= 0 {
		firInput, firTaps, firOutput = nil, nil, nil
		firInputLen, firTapsLen = 0, 0
		return
	}
	firInput = make([]float32, inputLen)
	firTaps = make([]float32, tapsLen)
	firOutput = make([]float32, inputLen+tapsLen-1)
	firInputLen, firTapsLen = inputLen, tapsLen
	js.CopyBytesToGo(f32AsBytes(firInput), asUint8Array(inputJs))
	js.CopyBytesToGo(f32AsBytes(firTaps), asUint8Array(tapsJs))
}

// firStaged is the timed entry point: the kernel on the staged input. It is a
// Wasm export, which the page calls directly, like a C export. A function
// published through js.FuncOf is dispatched through wasm_exec.js and the Go
// scheduler on every call; only the entry points that run once go that way.
// The kernel does not modify its inputs, so nothing is restored.
//
//go:wasmexport fir_staged
func firStaged() {
	fir(firInput, firTaps, firOutput, firInputLen, firTapsLen)
}

// readFirOut copies the last output to the caller, for the output check.
func readFirOut(outputJs js.Value) {
	js.CopyBytesToJS(asUint8Array(outputJs), f32AsBytes(firOutput))
}

// fir is the kernel, a mirror of fir.c.
func fir(input, taps, output []float32, inputLen, tapsLen int) {
	if inputLen <= 0 || tapsLen <= 0 {
		return
	}
	outLen := inputLen + tapsLen - 1

	input = input[:inputLen]
	taps = taps[:tapsLen]
	output = output[:outLen]

	clear(output)

	for i := 0; i < inputLen; i++ {
		sample := input[i]
		for j := 0; j < tapsLen; j++ {
			output[i+j] += sample * taps[j]
		}
	}
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	// fir stages, runs and reads back in one call, for callers that pass
	// their arrays along. Nothing times it.
	firFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageFir(args[0], args[1], args[2], args[3].Int(), args[4].Int())
		firStaged()
		readFirOut(args[2])
		return nil
	})
	stageFirFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageFir(args[0], args[1], args[2], args[3].Int(), args[4].Int())
		return nil
	})
	readFirOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readFirOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !closed {
			closed = true
			close(done)
		}
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("fir", firFn)
	obj.Set("stage_fir", stageFirFn)
	obj.Set("read_fir_out", readFirOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	firFn.Release()
	stageFirFn.Release()
	readFirOutFn.Release()
	disposeFn.Release()
}
