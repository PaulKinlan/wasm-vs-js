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

	sumScratch  []uint32
	realScratch []float32
	imagScratch []float32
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

func sumU32(valuesJs js.Value) uint32 {
	n := valuesJs.Length()
	if n <= 0 {
		return 0
	}
	if cap(sumScratch) < n {
		sumScratch = make([]uint32, n)
	}
	buf := sumScratch[:n]
	js.CopyBytesToGo(u32AsBytes(buf), asUint8Array(valuesJs))

	var total uint32
	for _, v := range buf {
		total += v
	}
	return total
}

func fftButterfly(realJs, imagJs js.Value, length int) {
	if length <= 0 {
		return
	}
	if cap(realScratch) < length {
		realScratch = make([]float32, length)
	}
	if cap(imagScratch) < length {
		imagScratch = make([]float32, length)
	}
	r := realScratch[:length]
	im := imagScratch[:length]

	realU8 := asUint8Array(realJs)
	imagU8 := asUint8Array(imagJs)
	js.CopyBytesToGo(f32AsBytes(r), realU8)
	js.CopyBytesToGo(f32AsBytes(im), imagU8)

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

	js.CopyBytesToJS(realU8, f32AsBytes(r))
	js.CopyBytesToJS(imagU8, f32AsBytes(im))
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	sumFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		return sumU32(args[0])
	})
	fftFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		fftButterfly(args[0], args[1], args[2].Int())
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
	obj.Set("fft_butterfly", fftFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	sumFn.Release()
	fftFn.Release()
	disposeFn.Release()
}
