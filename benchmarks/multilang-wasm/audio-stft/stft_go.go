//go:build js && wasm

// audio-stft Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror of stft.c /
// stft.dart: windowing + radix-2 FFT over overlapping frames in strict f32.
package main

import (
	"syscall/js"
	"unsafe"
)

var (
	uint8ArrayCtor js.Value

	// The staged input, and the arrays the kernel writes.
	stftInput     []float32
	stftInputLen  int
	stftFrameSize int
	stftHopSize   int
	stftWindow    []float32
	stftTwiddle   []float32
	stftScratch   []float32
	stftSpec      []float32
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

func fftRadix2(data []float32, n int, twiddle []float32) {
	for i, j := 1, 0; i < n; i++ {
		bit := n >> 1
		for j&bit != 0 {
			j ^= bit
			bit >>= 1
		}
		j ^= bit
		if i < j {
			ri := i * 2
			rj := j * 2
			data[ri], data[rj] = data[rj], data[ri]
			data[ri+1], data[rj+1] = data[rj+1], data[ri+1]
		}
	}

	twIdx := 0
	for length := 2; length <= n; length <<= 1 {
		halfLen := length >> 1
		for i := 0; i < n; i += length {
			tw := twIdx
			for j := 0; j < halfLen; j++ {
				wCos := twiddle[tw]
				wSin := twiddle[tw+1]
				tw += 2
				evenIdx := (i + j) * 2
				oddIdx := (i + j + halfLen) * 2
				evenRe := data[evenIdx]
				evenIm := data[evenIdx+1]
				oddRe := data[oddIdx]
				oddIm := data[oddIdx+1]
				tRe := wCos*oddRe - wSin*oddIm
				tIm := wCos*oddIm + wSin*oddRe
				data[evenIdx] = evenRe + tRe
				data[evenIdx+1] = evenIm + tIm
				data[oddIdx] = evenRe - tRe
				data[oddIdx+1] = evenIm - tIm
			}
		}
		twIdx += halfLen * 2
	}
}

// stageStft copies the three inputs into Go memory, remembers the sizes and
// allocates the scratch and spectrogram arrays. The harness calls it once,
// before timing, the way it writes the inputs into a linear-memory module and
// lays out that module's scratch and spectrogram regions. Of the scratch and
// spectrogram arguments only the lengths are used.
func stageStft(
	inputJs js.Value,
	inputLen int,
	frameSize int,
	hopSize int,
	windowJs js.Value,
	twiddleJs js.Value,
	scratchJs js.Value,
	spectrogramJs js.Value,
) {
	stftInput = make([]float32, inputJs.Length())
	stftWindow = make([]float32, windowJs.Length())
	stftTwiddle = make([]float32, twiddleJs.Length())
	stftScratch = make([]float32, scratchJs.Length())
	stftSpec = make([]float32, spectrogramJs.Length())
	stftInputLen = inputLen
	stftFrameSize = frameSize
	stftHopSize = hopSize

	if len(stftInput) > 0 {
		js.CopyBytesToGo(f32AsBytes(stftInput), asUint8Array(inputJs))
	}
	if len(stftWindow) > 0 {
		js.CopyBytesToGo(f32AsBytes(stftWindow), asUint8Array(windowJs))
	}
	if len(stftTwiddle) > 0 {
		js.CopyBytesToGo(f32AsBytes(stftTwiddle), asUint8Array(twiddleJs))
	}
}

// stftStaged is the timed entry point: the kernel on the staged data. It is
// a Wasm export, which the page calls directly, like a C export. A function
// published through js.FuncOf is dispatched through wasm_exec.js and the Go
// scheduler on every call; only the entry points that run once go that way.
// The kernel does not modify its inputs, so nothing is restored.
//
//go:wasmexport stft_staged
func stftStaged() {
	stft(
		stftInput,
		stftInputLen,
		stftFrameSize,
		stftHopSize,
		stftWindow,
		stftTwiddle,
		stftScratch,
		stftSpec,
	)
}

// readStftOut copies the spectrogram of the last run to the caller, for the
// output check.
func readStftOut(spectrogramJs js.Value) {
	if len(stftSpec) > 0 {
		js.CopyBytesToJS(asUint8Array(spectrogramJs), f32AsBytes(stftSpec))
	}
}

// stft is the kernel, a mirror of stft.c.
func stft(
	input []float32,
	inputLen int,
	frameSize int,
	hopSize int,
	window []float32,
	twiddle []float32,
	scratch []float32,
	spectrogram []float32,
) {
	if inputLen < frameSize || frameSize <= 0 || hopSize <= 0 {
		return
	}
	numFrames := 1 + (inputLen-frameSize)/hopSize
	frameFloats := frameSize * 2

	for frame := 0; frame < numFrames; frame++ {
		offset := frame * hopSize
		for i := 0; i < frameSize; i++ {
			scratch[i*2] = input[offset+i] * window[i]
			scratch[i*2+1] = 0
		}
		fftRadix2(scratch, frameSize, twiddle)
		specOffset := frame * frameFloats
		copy(spectrogram[specOffset:specOffset+frameFloats], scratch)
	}
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	stage := func(args []js.Value) {
		stageStft(
			args[0],
			args[1].Int(),
			args[2].Int(),
			args[3].Int(),
			args[4],
			args[5],
			args[6],
			args[7],
		)
	}

	// stft stages, runs and reads back in one call, for callers that pass
	// their arrays along. Nothing times it.
	stftFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stage(args)
		stftStaged()
		readStftOut(args[7])
		return nil
	})
	stageStftFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stage(args)
		return nil
	})
	readStftOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readStftOut(args[0])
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
	obj.Set("stft", stftFn)
	obj.Set("stage_stft", stageStftFn)
	obj.Set("read_stft_out", readStftOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	stftFn.Release()
	stageStftFn.Release()
	readStftOutFn.Release()
	disposeFn.Release()
}
