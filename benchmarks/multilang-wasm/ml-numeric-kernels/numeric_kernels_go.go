// ml-numeric-kernels Go / Wasm (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of numeric_kernels.c and numeric_kernels.dart: GEMM f32/i8,
// Conv f32/i8, Softmax f32/i8 on the frozen shapes (GEMM 8x7x9, CONV
// 8x8x3->4 k3/s1/p1, SOFTMAX 8x16).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

var softmaxI8Lut = [9]int32{256, 94, 35, 13, 5, 2, 1, 0, 0}

type numericKernelsState struct {
	u8Ctor js.Value

	gemmF32A   [72]float32
	gemmF32B   [63]float32
	gemmF32Out [56]float32

	gemmI8A   [72]int8
	gemmI8B   [63]int8
	gemmI8Out [56]int32

	convF32In  [192]float32
	convF32W   [108]float32
	convF32Out [256]float32

	convI8In  [192]int8
	convI8W   [108]int8
	convI8Out [256]int32

	smF32In  [128]float32
	smF32Out [128]float32

	smI8In  [128]int8
	smI8Out [128]uint8
}

func (s *numericKernelsState) asUint8View(v js.Value) js.Value {
	return s.u8Ctor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func copyF32FromJS(dst []float32, srcView js.Value) {
	if len(dst) == 0 {
		return
	}
	js.CopyBytesToGo(unsafe.Slice((*byte)(unsafe.Pointer(&dst[0])), len(dst)*4), srcView)
}

func copyF32ToJS(dstView js.Value, src []float32) {
	if len(src) == 0 {
		return
	}
	js.CopyBytesToJS(dstView, unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4))
}

func copyI8FromJS(dst []int8, srcView js.Value) {
	if len(dst) == 0 {
		return
	}
	js.CopyBytesToGo(unsafe.Slice((*byte)(unsafe.Pointer(&dst[0])), len(dst)), srcView)
}

func copyI32ToJS(dstView js.Value, src []int32) {
	if len(src) == 0 {
		return
	}
	js.CopyBytesToJS(dstView, unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4))
}

var globalNumeric *numericKernelsState

func runGemmF32(a, b, out []float32) {
	for i := 0; i < 8; i++ {
		for j := 0; j < 7; j++ {
			acc := float32(0.0)
			for k := 0; k < 9; k++ {
				acc = acc + a[i*9+k]*b[k*7+j]
			}
			if acc == 0 {
				acc = 0
			}
			out[i*7+j] = acc
		}
	}
}

func runGemmI8(a, b []int8, out []int32) {
	for i := 0; i < 8; i++ {
		for j := 0; j < 7; j++ {
			acc := int32(0)
			for k := 0; k < 9; k++ {
				acc += int32(a[i*9+k]) * int32(b[k*7+j])
			}
			out[i*7+j] = acc
		}
	}
}

func runConvF32(input, weights, out []float32) {
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			for o := 0; o < 4; o++ {
				acc := float32(0.0)
				for ky := 0; ky < 3; ky++ {
					for kx := 0; kx < 3; kx++ {
						iy := y + ky - 1
						ix := x + kx - 1
						if iy < 0 || ix < 0 || iy >= 8 || ix >= 8 {
							continue
						}
						for c := 0; c < 3; c++ {
							acc = acc + input[(iy*8+ix)*3+c]*weights[((ky*3+kx)*3+c)*4+o]
						}
					}
				}
				if acc == 0 {
					acc = 0
				}
				out[(y*8+x)*4+o] = acc
			}
		}
	}
}

func runConvI8(input, weights []int8, out []int32) {
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			for o := 0; o < 4; o++ {
				acc := int32(0)
				for ky := 0; ky < 3; ky++ {
					for kx := 0; kx < 3; kx++ {
						iy := y + ky - 1
						ix := x + kx - 1
						if iy < 0 || ix < 0 || iy >= 8 || ix >= 8 {
							continue
						}
						for c := 0; c < 3; c++ {
							acc += int32(input[(iy*8+ix)*3+c]) * int32(weights[((ky*3+kx)*3+c)*4+o])
						}
					}
				}
				out[(y*8+x)*4+o] = acc
			}
		}
	}
}

func expApproxF32(value float32) float32 {
	x := value
	if x < -8.0 {
		x = -8.0
	} else if x > 0.0 {
		x = 0.0
	}
	y := float32(1.0) + x/float32(256.0)
	for i := 0; i < 8; i++ {
		y = y * y
	}
	return y
}

func runSoftmaxF32(input, out []float32) {
	for r := 0; r < 8; r++ {
		base := r * 16
		maxVal := input[base]
		for c := 1; c < 16; c++ {
			if input[base+c] > maxVal {
				maxVal = input[base+c]
			}
		}
		sum := float32(0.0)
		for c := 0; c < 16; c++ {
			e := expApproxF32(input[base+c] - maxVal)
			out[base+c] = e
			sum = sum + e
		}
		for c := 0; c < 16; c++ {
			v := out[base+c] / sum
			if v == 0 {
				v = 0
			}
			out[base+c] = v
		}
	}
}

func runSoftmaxI8(input []int8, out []uint8) {
	for r := 0; r < 8; r++ {
		base := r * 16
		maxVal := int32(input[base])
		maxIndex := 0
		for c := 1; c < 16; c++ {
			v := int32(input[base+c])
			if v > maxVal {
				maxVal = v
				maxIndex = c
			}
		}
		sum := int32(0)
		for c := 0; c < 16; c++ {
			d := maxVal - int32(input[base+c])
			if d > 8 {
				d = 8
			}
			sum += softmaxI8Lut[d]
		}
		quantized := int32(0)
		for c := 0; c < 16; c++ {
			d := maxVal - int32(input[base+c])
			if d > 8 {
				d = 8
			}
			q := (softmaxI8Lut[d]*255 + sum/2) / sum
			out[base+c] = uint8(q)
			quantized += q
		}
		out[base+maxIndex] = uint8(int32(out[base+maxIndex]) + 255 - quantized)
	}
}

//go:wasmexport gemmF32_staged
func gemmF32Staged() {
	runGemmF32(globalNumeric.gemmF32A[:], globalNumeric.gemmF32B[:], globalNumeric.gemmF32Out[:])
}

//go:wasmexport gemmI8_staged
func gemmI8Staged() {
	runGemmI8(globalNumeric.gemmI8A[:], globalNumeric.gemmI8B[:], globalNumeric.gemmI8Out[:])
}

//go:wasmexport convF32_staged
func convF32Staged() {
	runConvF32(globalNumeric.convF32In[:], globalNumeric.convF32W[:], globalNumeric.convF32Out[:])
}

//go:wasmexport convI8_staged
func convI8Staged() {
	runConvI8(globalNumeric.convI8In[:], globalNumeric.convI8W[:], globalNumeric.convI8Out[:])
}

//go:wasmexport softmaxF32_staged
func softmaxF32Staged() {
	runSoftmaxF32(globalNumeric.smF32In[:], globalNumeric.smF32Out[:])
}

//go:wasmexport softmaxI8_staged
func softmaxI8Staged() {
	runSoftmaxI8(globalNumeric.smI8In[:], globalNumeric.smI8Out[:])
}

func (s *numericKernelsState) stageGemmF32(aJs, bJs js.Value) {
	copyF32FromJS(s.gemmF32A[:], s.asUint8View(aJs))
	copyF32FromJS(s.gemmF32B[:], s.asUint8View(bJs))
}

func (s *numericKernelsState) stageGemmI8(aJs, bJs js.Value) {
	copyI8FromJS(s.gemmI8A[:], s.asUint8View(aJs))
	copyI8FromJS(s.gemmI8B[:], s.asUint8View(bJs))
}

func (s *numericKernelsState) stageConvF32(inputJs, weightsJs js.Value) {
	copyF32FromJS(s.convF32In[:], s.asUint8View(inputJs))
	copyF32FromJS(s.convF32W[:], s.asUint8View(weightsJs))
}

func (s *numericKernelsState) stageConvI8(inputJs, weightsJs js.Value) {
	copyI8FromJS(s.convI8In[:], s.asUint8View(inputJs))
	copyI8FromJS(s.convI8W[:], s.asUint8View(weightsJs))
}

func (s *numericKernelsState) stageSoftmaxF32(inputJs js.Value) {
	copyF32FromJS(s.smF32In[:], s.asUint8View(inputJs))
}

func (s *numericKernelsState) stageSoftmaxI8(inputJs js.Value) {
	copyI8FromJS(s.smI8In[:], s.asUint8View(inputJs))
}

func (s *numericKernelsState) readGemmF32Out(outJs js.Value) {
	copyF32ToJS(s.asUint8View(outJs), s.gemmF32Out[:])
}

func (s *numericKernelsState) readGemmI8Out(outJs js.Value) {
	copyI32ToJS(s.asUint8View(outJs), s.gemmI8Out[:])
}

func (s *numericKernelsState) readConvF32Out(outJs js.Value) {
	copyF32ToJS(s.asUint8View(outJs), s.convF32Out[:])
}

func (s *numericKernelsState) readConvI8Out(outJs js.Value) {
	copyI32ToJS(s.asUint8View(outJs), s.convI8Out[:])
}

func (s *numericKernelsState) readSoftmaxF32Out(outJs js.Value) {
	copyF32ToJS(s.asUint8View(outJs), s.smF32Out[:])
}

func (s *numericKernelsState) readSoftmaxI8Out(outJs js.Value) {
	js.CopyBytesToJS(outJs, s.smI8Out[:])
}

func (s *numericKernelsState) gemmF32(aJs, bJs, outJs js.Value) {
	s.stageGemmF32(aJs, bJs)
	gemmF32Staged()
	s.readGemmF32Out(outJs)
}

func (s *numericKernelsState) gemmI8(aJs, bJs, outJs js.Value) {
	s.stageGemmI8(aJs, bJs)
	gemmI8Staged()
	s.readGemmI8Out(outJs)
}

func (s *numericKernelsState) convF32(inputJs, weightsJs, outJs js.Value) {
	s.stageConvF32(inputJs, weightsJs)
	convF32Staged()
	s.readConvF32Out(outJs)
}

func (s *numericKernelsState) convI8(inputJs, weightsJs, outJs js.Value) {
	s.stageConvI8(inputJs, weightsJs)
	convI8Staged()
	s.readConvI8Out(outJs)
}

func (s *numericKernelsState) softmaxF32(inputJs, outJs js.Value) {
	s.stageSoftmaxF32(inputJs)
	softmaxF32Staged()
	s.readSoftmaxF32Out(outJs)
}

func (s *numericKernelsState) softmaxI8(inputJs, outJs js.Value) {
	s.stageSoftmaxI8(inputJs)
	softmaxI8Staged()
	s.readSoftmaxI8Out(outJs)
}

func main() {
	globalNumeric = &numericKernelsState{
		u8Ctor: js.Global().Get("Uint8Array"),
	}
	state := globalNumeric
	done := make(chan struct{})
	var disposeOnce sync.Once

	var funcs []js.Func
	register := func(obj js.Value, name string, fn func(js.Value, []js.Value) any) {
		f := js.FuncOf(fn)
		funcs = append(funcs, f)
		obj.Set(name, f)
	}
	defer func() {
		for _, f := range funcs {
			f.Release()
		}
	}()

	obj := js.Global().Get("Object").New()
	register(obj, "stage_gemmF32", func(_ js.Value, args []js.Value) any { state.stageGemmF32(args[0], args[1]); return nil })
	register(obj, "stage_gemmI8", func(_ js.Value, args []js.Value) any { state.stageGemmI8(args[0], args[1]); return nil })
	register(obj, "stage_convF32", func(_ js.Value, args []js.Value) any { state.stageConvF32(args[0], args[1]); return nil })
	register(obj, "stage_convI8", func(_ js.Value, args []js.Value) any { state.stageConvI8(args[0], args[1]); return nil })
	register(obj, "stage_softmaxF32", func(_ js.Value, args []js.Value) any { state.stageSoftmaxF32(args[0]); return nil })
	register(obj, "stage_softmaxI8", func(_ js.Value, args []js.Value) any { state.stageSoftmaxI8(args[0]); return nil })
	register(obj, "read_gemmF32_out", func(_ js.Value, args []js.Value) any { state.readGemmF32Out(args[0]); return nil })
	register(obj, "read_gemmI8_out", func(_ js.Value, args []js.Value) any { state.readGemmI8Out(args[0]); return nil })
	register(obj, "read_convF32_out", func(_ js.Value, args []js.Value) any { state.readConvF32Out(args[0]); return nil })
	register(obj, "read_convI8_out", func(_ js.Value, args []js.Value) any { state.readConvI8Out(args[0]); return nil })
	register(obj, "read_softmaxF32_out", func(_ js.Value, args []js.Value) any { state.readSoftmaxF32Out(args[0]); return nil })
	register(obj, "read_softmaxI8_out", func(_ js.Value, args []js.Value) any { state.readSoftmaxI8Out(args[0]); return nil })
	register(obj, "gemmF32", func(_ js.Value, args []js.Value) any { state.gemmF32(args[0], args[1], args[2]); return nil })
	register(obj, "gemmI8", func(_ js.Value, args []js.Value) any { state.gemmI8(args[0], args[1], args[2]); return nil })
	register(obj, "convF32", func(_ js.Value, args []js.Value) any { state.convF32(args[0], args[1], args[2]); return nil })
	register(obj, "convI8", func(_ js.Value, args []js.Value) any { state.convI8(args[0], args[1], args[2]); return nil })
	register(obj, "softmaxF32", func(_ js.Value, args []js.Value) any { state.softmaxF32(args[0], args[1]); return nil })
	register(obj, "softmaxI8", func(_ js.Value, args []js.Value) any { state.softmaxI8(args[0], args[1]); return nil })
	register(obj, "__dispose", func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})
	js.Global().Set("goKernels", obj)
	<-done
}
