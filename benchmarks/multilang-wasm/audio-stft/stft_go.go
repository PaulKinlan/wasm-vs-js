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

	inputBuf   []float32
	windowBuf  []float32
	twiddleBuf []float32
	scratchBuf []float32
	specBuf    []float32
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

func stft(
	inputJs js.Value,
	inputLen int,
	frameSize int,
	hopSize int,
	windowJs js.Value,
	twiddleJs js.Value,
	scratchJs js.Value,
	spectrogramJs js.Value,
) {
	if inputLen < frameSize || frameSize <= 0 || hopSize <= 0 {
		return
	}
	numFrames := 1 + (inputLen-frameSize)/hopSize
	twiddleLen := twiddleJs.Length()
	frameFloats := frameSize * 2
	specFloats := numFrames * frameFloats

	if cap(inputBuf) < inputLen {
		inputBuf = make([]float32, inputLen)
	}
	if cap(windowBuf) < frameSize {
		windowBuf = make([]float32, frameSize)
	}
	if cap(twiddleBuf) < twiddleLen {
		twiddleBuf = make([]float32, twiddleLen)
	}
	if cap(scratchBuf) < frameFloats {
		scratchBuf = make([]float32, frameFloats)
	}
	if cap(specBuf) < specFloats {
		specBuf = make([]float32, specFloats)
	}

	input := inputBuf[:inputLen]
	window := windowBuf[:frameSize]
	twiddle := twiddleBuf[:twiddleLen]
	scratch := scratchBuf[:frameFloats]
	spec := specBuf[:specFloats]

	js.CopyBytesToGo(f32AsBytes(input), asUint8Array(inputJs))
	js.CopyBytesToGo(f32AsBytes(window), asUint8Array(windowJs))
	if twiddleLen > 0 {
		js.CopyBytesToGo(f32AsBytes(twiddle), asUint8Array(twiddleJs))
	}

	for frame := 0; frame < numFrames; frame++ {
		offset := frame * hopSize
		for i := 0; i < frameSize; i++ {
			scratch[i*2] = input[offset+i] * window[i]
			scratch[i*2+1] = 0
		}
		fftRadix2(scratch, frameSize, twiddle)
		specOffset := frame * frameFloats
		copy(spec[specOffset:specOffset+frameFloats], scratch)
	}

	if scratchJs.Length() >= frameFloats {
		js.CopyBytesToJS(asUint8Array(scratchJs), f32AsBytes(scratch))
	}
	js.CopyBytesToJS(asUint8Array(spectrogramJs), f32AsBytes(spec))
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	stftFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stft(
			args[0],
			args[1].Int(),
			args[2].Int(),
			args[3].Int(),
			args[4],
			args[5],
			args[6],
			args[7],
		)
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
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	stftFn.Release()
	disposeFn.Release()
}
