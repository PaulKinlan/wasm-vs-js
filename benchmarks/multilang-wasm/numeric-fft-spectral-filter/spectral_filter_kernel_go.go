// Radix-2 f32 FFT Spectral Filter Go/Wasm kernel (Track A) — exact mirror of
// spectral_filter_kernel.dart, spectral_filter_kernel.c, and
// benchmarks/base/numeric-fft-spectral-filter/workload.js.
//
// Strict IEEE-754 float32 arithmetic preserves exact bit-identity (0x9900ce1c)
// across all 131,072 output float32 components.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

var (
	uint8ArrayCtor js.Value

	signalBuf   []float32
	windowBuf   []float32
	twiddlesBuf []float32
	gainsBuf    []float32
	dataBuf     []float32
)

func ensureF32(buf *[]float32, n int) []float32 {
	if cap(*buf) < n {
		*buf = make([]float32, n)
	} else {
		*buf = (*buf)[:n]
	}
	return *buf
}

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func copyF32FromJS(dst []float32, src js.Value) {
	if len(dst) == 0 {
		return
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&dst[0])), len(dst)*4)
	js.CopyBytesToGo(raw, asUint8Array(src))
}

func copyF32ToJS(dst js.Value, src []float32) {
	if len(src) == 0 {
		return
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
	js.CopyBytesToJS(asUint8Array(dst), raw)
}

func fftRadix2F32(data []float32, n int, twiddles []float32) {
	j := 0
	for i := 1; i < n; i++ {
		bit := n >> 1
		for (j & bit) != 0 {
			j ^= bit
			bit >>= 1
		}
		j ^= bit
		if i < j {
			left := i << 1
			right := j << 1
			data[left], data[right] = data[right], data[left]
			data[left+1], data[right+1] = data[right+1], data[left+1]
		}
	}

	twStart := 0
	for length := 2; length <= n; length <<= 1 {
		half := length >> 1
		for start := 0; start < n; start += length {
			tw := twStart
			for k := 0; k < half; k++ {
				wc := twiddles[tw]
				ws := twiddles[tw+1]
				tw += 2
				even := (start + k) << 1
				odd := (start + k + half) << 1
				er := data[even]
				ei := data[even+1]
				orVal := data[odd]
				oi := data[odd+1]
				tr := wc*orVal - ws*oi
				ti := wc*oi + ws*orVal
				data[even] = er + tr
				data[even+1] = ei + ti
				data[odd] = er - tr
				data[odd+1] = ei - ti
			}
		}
		twStart += half << 1
	}
}

func spectralFilter(_ js.Value, args []js.Value) any {
	n := args[5].Int()
	if n <= 0 {
		return uint32(0)
	}

	signal := ensureF32(&signalBuf, n)
	window := ensureF32(&windowBuf, n)
	twiddles := ensureF32(&twiddlesBuf, (n-1)*2)
	gains := ensureF32(&gainsBuf, n)
	data := ensureF32(&dataBuf, n*2)

	copyF32FromJS(signal, args[0])
	copyF32FromJS(window, args[1])
	copyF32FromJS(twiddles, args[2])
	copyF32FromJS(gains, args[3])

	for i := 0; i < n; i++ {
		idx := i << 1
		data[idx] = signal[i] * window[i]
		data[idx+1] = 0
	}

	fftRadix2F32(data, n, twiddles)

	for i := 0; i < n; i++ {
		idx := i << 1
		g := gains[i]
		data[idx] = data[idx] * g
		data[idx+1] = -(data[idx+1] * g)
	}

	fftRadix2F32(data, n, twiddles)

	scale := float32(1.0 / float64(n))
	for i := 0; i < n; i++ {
		idx := i << 1
		data[idx] = data[idx] * scale
		data[idx+1] = (-data[idx+1]) * scale
	}

	copyF32ToJS(args[4], data)
	return uint32(n << 1)
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("spectral_filter", js.FuncOf(spectralFilter))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)

	<-done
}
