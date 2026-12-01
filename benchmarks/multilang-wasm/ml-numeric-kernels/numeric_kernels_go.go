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

func (s *numericKernelsState) gemmF32(aJs, bJs, outJs js.Value) {
	a := s.gemmF32A[:]
	b := s.gemmF32B[:]
	out := s.gemmF32Out[:]
	copyF32FromJS(a, s.asUint8View(aJs))
	copyF32FromJS(b, s.asUint8View(bJs))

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
	copyF32ToJS(s.asUint8View(outJs), out)
}

func (s *numericKernelsState) gemmI8(aJs, bJs, outJs js.Value) {
	a := s.gemmI8A[:]
	b := s.gemmI8B[:]
	out := s.gemmI8Out[:]
	copyI8FromJS(a, s.asUint8View(aJs))
	copyI8FromJS(b, s.asUint8View(bJs))

	for i := 0; i < 8; i++ {
		for j := 0; j < 7; j++ {
			acc := int32(0)
			for k := 0; k < 9; k++ {
				acc += int32(a[i*9+k]) * int32(b[k*7+j])
			}
			out[i*7+j] = acc
		}
	}
	copyI32ToJS(s.asUint8View(outJs), out)
}

func (s *numericKernelsState) convF32(inputJs, weightsJs, outJs js.Value) {
	input := s.convF32In[:]
	weights := s.convF32W[:]
	out := s.convF32Out[:]
	copyF32FromJS(input, s.asUint8View(inputJs))
	copyF32FromJS(weights, s.asUint8View(weightsJs))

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
	copyF32ToJS(s.asUint8View(outJs), out)
}

func (s *numericKernelsState) convI8(inputJs, weightsJs, outJs js.Value) {
	input := s.convI8In[:]
	weights := s.convI8W[:]
	out := s.convI8Out[:]
	copyI8FromJS(input, s.asUint8View(inputJs))
	copyI8FromJS(weights, s.asUint8View(weightsJs))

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
	copyI32ToJS(s.asUint8View(outJs), out)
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

func (s *numericKernelsState) softmaxF32(inputJs, outJs js.Value) {
	input := s.smF32In[:]
	out := s.smF32Out[:]
	copyF32FromJS(input, s.asUint8View(inputJs))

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
	copyF32ToJS(s.asUint8View(outJs), out)
}

func (s *numericKernelsState) softmaxI8(inputJs, outJs js.Value) {
	input := s.smI8In[:]
	out := s.smI8Out[:]
	copyI8FromJS(input, s.asUint8View(inputJs))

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
	js.CopyBytesToJS(outJs, out)
}

func main() {
	state := &numericKernelsState{
		u8Ctor: js.Global().Get("Uint8Array"),
	}
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("gemmF32", js.FuncOf(func(this js.Value, args []js.Value) any {
		state.gemmF32(args[0], args[1], args[2])
		return nil
	}))
	obj.Set("gemmI8", js.FuncOf(func(this js.Value, args []js.Value) any {
		state.gemmI8(args[0], args[1], args[2])
		return nil
	}))
	obj.Set("convF32", js.FuncOf(func(this js.Value, args []js.Value) any {
		state.convF32(args[0], args[1], args[2])
		return nil
	}))
	obj.Set("convI8", js.FuncOf(func(this js.Value, args []js.Value) any {
		state.convI8(args[0], args[1], args[2])
		return nil
	}))
	obj.Set("softmaxF32", js.FuncOf(func(this js.Value, args []js.Value) any {
		state.softmaxF32(args[0], args[1])
		return nil
	}))
	obj.Set("softmaxI8", js.FuncOf(func(this js.Value, args []js.Value) any {
		state.softmaxI8(args[0], args[1])
		return nil
	}))
	obj.Set("__dispose", js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
