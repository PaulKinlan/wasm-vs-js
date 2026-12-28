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

	// The staged input, and the array the kernel writes.
	signalBuf   []float32
	windowBuf   []float32
	twiddlesBuf []float32
	gainsBuf    []float32
	dataBuf     []float32
	stagedN     int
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

// stageSpectralFilter copies the four inputs into Go memory, allocates the
// output array and remembers n. The harness calls it once, before timing, the
// way it writes the inputs into a linear-memory module. Of the output argument
// nothing is used; the output holds 2n values.
func stageSpectralFilter(
	signalJs js.Value,
	windowJs js.Value,
	twiddlesJs js.Value,
	gainsJs js.Value,
	_ js.Value, // dataJs
	n int,
) {
	stagedN = n
	count, twiddleCount := n, (n-1)*2
	if n <= 0 {
		count, twiddleCount = 0, 0
	}

	signal := ensureF32(&signalBuf, count)
	window := ensureF32(&windowBuf, count)
	twiddles := ensureF32(&twiddlesBuf, twiddleCount)
	gains := ensureF32(&gainsBuf, count)
	ensureF32(&dataBuf, count*2)

	copyF32FromJS(signal, signalJs)
	copyF32FromJS(window, windowJs)
	copyF32FromJS(twiddles, twiddlesJs)
	copyF32FromJS(gains, gainsJs)
}

// spectralFilterStaged is the timed entry point: the kernel on the staged
// data. It is a Wasm export, which the page calls directly, like a C export.
// A function published through js.FuncOf is dispatched through wasm_exec.js
// and the Go scheduler on every call; only the entry points that run once go
// that way. The kernel does not modify its inputs, so nothing is restored.
//
//go:wasmexport spectral_filter_staged
func spectralFilterStaged() uint32 {
	return spectralFilter(signalBuf, windowBuf, twiddlesBuf, gainsBuf, dataBuf, stagedN)
}

// readSpectralFilterOut copies the last result to the caller, for the output
// check.
func readSpectralFilterOut(dataJs js.Value) {
	copyF32ToJS(dataJs, dataBuf)
}

// spectralFilter is the kernel, a mirror of spectral_filter_kernel.c.
func spectralFilter(signal, window, twiddles, gains, data []float32, n int) uint32 {
	if n <= 0 {
		return 0
	}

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

	return uint32(n << 1)
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	stage := func(args []js.Value) {
		stageSpectralFilter(args[0], args[1], args[2], args[3], args[4], args[5].Int())
	}

	// spectral_filter stages, runs and reads back in one call, for callers
	// that pass their arrays along. Nothing times it.
	spectralFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stage(args)
		count := spectralFilterStaged()
		readSpectralFilterOut(args[4])
		return count
	})
	stageSpectralFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stage(args)
		return nil
	})
	readSpectralOutFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		readSpectralFilterOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("spectral_filter", spectralFn)
	obj.Set("stage_spectral_filter", stageSpectralFn)
	obj.Set("read_spectral_filter_out", readSpectralOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	spectralFn.Release()
	stageSpectralFn.Release()
	readSpectralOutFn.Release()
	disposeFn.Release()
}
