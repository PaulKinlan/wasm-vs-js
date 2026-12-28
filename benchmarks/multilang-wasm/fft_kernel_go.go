//go:build js && wasm

// Go (GOOS=js GOARCH=wasm) Track A kernels for multilang-wasm (sum_u32 +
// fft_butterfly), shared across audio-fft, fft-kernel, multilang-wasm, and
// sum-u32 manifests. Exact mirror of fft_kernel.c / fft_kernel.dart.
package main

import (
	"syscall/js"
	"unsafe"
)

const (
	f32Pi     float32 = 3.14159265358979323846
	f32HalfPi float32 = 1.57079632679489661923
)

var (
	f32TwoPi       = float32(2.0) * f32Pi
	uint8ArrayCtor js.Value

	sumInput []uint32

	// The staged FFT input, and the arrays the transform runs on.
	fftBaseReal []float32
	fftBaseImag []float32
	fftReal     []float32
	fftImag     []float32
)

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func u32AsBytes(s []uint32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
}

func f32AsBytes(s []float32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
}

func sinfCustom(x float32) float32 {
	for x > f32Pi {
		x -= f32TwoPi
	}
	for x < -f32Pi {
		x += f32TwoPi
	}
	x2 := x * x
	x3 := x * x2
	x5 := x3 * x2
	x7 := x5 * x2
	return ((x - (x3 / float32(6.0))) + (x5 / float32(120.0))) - (x7 / float32(5040.0))
}

func cosfCustom(x float32) float32 {
	return sinfCustom(x + f32HalfPi)
}

// stageSumU32 copies the input into Go memory. The harness calls it once,
// before timing, the way it writes the input into a linear-memory module.
func stageSumU32(valuesJs js.Value) {
	n := valuesJs.Length()
	if n < 0 {
		n = 0
	}
	if cap(sumInput) < n {
		sumInput = make([]uint32, n)
	}
	sumInput = sumInput[:n]
	js.CopyBytesToGo(u32AsBytes(sumInput), asUint8Array(valuesJs))
}

// sumU32 is the kernel, a mirror of sum_u32.c.
func sumU32(values []uint32) uint32 {
	var total uint32
	for _, v := range values {
		total += v
	}
	return total
}

// sumU32Staged is the timed entry point: the kernel on the staged input. It
// is a Wasm export, which the page calls directly, like a C export. A
// function published through js.FuncOf is dispatched through wasm_exec.js and
// the Go scheduler on every call; only the entry points that run once go
// that way.
//
//go:wasmexport sum_u32_staged
func sumU32Staged() uint32 {
	return sumU32(sumInput)
}

// stageFft copies the input into Go memory. The harness calls it once,
// before timing, the way it keeps the input of a linear-memory module ready.
func stageFft(realJs, imagJs js.Value, length int) {
	if length < 0 {
		length = 0
	}
	fftBaseReal = make([]float32, length)
	fftBaseImag = make([]float32, length)
	fftReal = make([]float32, length)
	fftImag = make([]float32, length)
	js.CopyBytesToGo(f32AsBytes(fftBaseReal), asUint8Array(realJs))
	js.CopyBytesToGo(f32AsBytes(fftBaseImag), asUint8Array(imagJs))
}

// fftButterflyStaged is the timed entry point. The transform works in place,
// so each call first restores the staged input, as the harness does for a
// linear-memory module before it calls fft_butterfly.
//
//go:wasmexport fft_butterfly_staged
func fftButterflyStaged() {
	copy(fftReal, fftBaseReal)
	copy(fftImag, fftBaseImag)
	fftButterfly(fftReal, fftImag)
}

// readFftOut copies the last result to the caller, for the output check.
func readFftOut(realJs, imagJs js.Value) {
	js.CopyBytesToJS(asUint8Array(realJs), f32AsBytes(fftReal))
	js.CopyBytesToJS(asUint8Array(imagJs), f32AsBytes(fftImag))
}

// fftButterfly is the kernel, a mirror of fft_kernel.c.
func fftButterfly(r, im []float32) {
	length := len(r)
	for step := 1; step < length; step <<= 1 {
		angle := -f32Pi / float32(step)
		wReal := cosfCustom(angle)
		wImag := sinfCustom(angle)
		for i := 0; i < length; i += step << 1 {
			curWReal := float32(1.0)
			curWImag := float32(0.0)
			for j := 0; j < step; j++ {
				u := i + j
				v := i + j + step
				tr := r[v]*curWReal - im[v]*curWImag
				ti := r[v]*curWImag + im[v]*curWReal
				r[v] = r[u] - tr
				im[v] = im[u] - ti
				r[u] = r[u] + tr
				im[u] = im[u] + ti
				nextWReal := curWReal*wReal - curWImag*wImag
				nextWImag := curWReal*wImag + curWImag*wReal
				curWReal = nextWReal
				curWImag = nextWImag
			}
		}
	}
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	// sum_u32 and fft_butterfly stage, run and read back in one call, for
	// callers that pass their arrays along. Nothing times them.
	sumFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageSumU32(args[0])
		return sumU32Staged()
	})
	stageSumFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageSumU32(args[0])
		return nil
	})
	fftFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageFft(args[0], args[1], args[2].Int())
		fftButterflyStaged()
		readFftOut(args[0], args[1])
		return nil
	})
	stageFftFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageFft(args[0], args[1], args[2].Int())
		return nil
	})
	readFftOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readFftOut(args[0], args[1])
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
	obj.Set("sum_u32", sumFn)
	obj.Set("stage_sum_u32", stageSumFn)
	obj.Set("fft_butterfly", fftFn)
	obj.Set("stage_fft", stageFftFn)
	obj.Set("read_fft_out", readFftOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	sumFn.Release()
	stageSumFn.Release()
	fftFn.Release()
	stageFftFn.Release()
	readFftOutFn.Release()
	disposeFn.Release()
}
