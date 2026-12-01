//go:build js && wasm

// audio-fir Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror of fir.c /
// fir.dart direct convolution: output[i+j] += input[i] * taps[j] in strict f32.
package main

import (
	"syscall/js"
	"unsafe"
)

var (
	uint8ArrayCtor js.Value

	inputScratch  []float32
	tapsScratch   []float32
	outputScratch []float32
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

func fir(inputJs, tapsJs, outputJs js.Value, inputLen, tapsLen int) {
	if inputLen <= 0 || tapsLen <= 0 {
		return
	}
	outLen := inputLen + tapsLen - 1

	if cap(inputScratch) < inputLen {
		inputScratch = make([]float32, inputLen)
	}
	if cap(tapsScratch) < tapsLen {
		tapsScratch = make([]float32, tapsLen)
	}
	if cap(outputScratch) < outLen {
		outputScratch = make([]float32, outLen)
	}

	input := inputScratch[:inputLen]
	taps := tapsScratch[:tapsLen]
	output := outputScratch[:outLen]

	js.CopyBytesToGo(f32AsBytes(input), asUint8Array(inputJs))
	js.CopyBytesToGo(f32AsBytes(taps), asUint8Array(tapsJs))
	clear(output)

	for i := 0; i < inputLen; i++ {
		sample := input[i]
		for j := 0; j < tapsLen; j++ {
			output[i+j] += sample * taps[j]
		}
	}

	js.CopyBytesToJS(asUint8Array(outputJs), f32AsBytes(output))
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	firFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		fir(args[0], args[1], args[2], args[3].Int(), args[4].Int())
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
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	firFn.Release()
	disposeFn.Release()
}
