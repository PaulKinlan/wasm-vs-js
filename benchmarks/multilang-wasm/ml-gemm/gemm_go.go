// ml-gemm Go / Wasm (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of gemm.c and gemm.dart: C = C0 + A * B, strict f32
// left-to-right accumulation in frozen ascending i/j/k order with +0.0
// signed-zero normalization.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

type gemmState struct {
	u8Ctor js.Value
	a      []float32
	b      []float32
	c0     []float32
	out    []float32
}

func (s *gemmState) asUint8View(v js.Value) js.Value {
	return s.u8Ctor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func ensureF32(buf []float32, n int) []float32 {
	if cap(buf) < n {
		return make([]float32, n)
	}
	return buf[:n]
}

func copyF32FromJS(dst []float32, srcView js.Value) {
	if len(dst) == 0 {
		return
	}
	dstBytes := unsafe.Slice((*byte)(unsafe.Pointer(&dst[0])), len(dst)*4)
	js.CopyBytesToGo(dstBytes, srcView)
}

func copyF32ToJS(dstView js.Value, src []float32) {
	if len(src) == 0 {
		return
	}
	srcBytes := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
	js.CopyBytesToJS(dstView, srcBytes)
}

func (s *gemmState) gemm(aJs, bJs, c0Js, outJs js.Value, m, n, k int) {
	if m <= 0 || n <= 0 || k < 0 {
		return
	}
	aLen := m * k
	bLen := k * n
	cLen := m * n

	s.a = ensureF32(s.a, aLen)
	s.b = ensureF32(s.b, bLen)
	s.c0 = ensureF32(s.c0, cLen)
	s.out = ensureF32(s.out, cLen)

	copyF32FromJS(s.a, s.asUint8View(aJs))
	copyF32FromJS(s.b, s.asUint8View(bJs))
	copyF32FromJS(s.c0, s.asUint8View(c0Js))

	a := s.a
	b := s.b
	c0 := s.c0
	out := s.out

	for i := 0; i < m; i++ {
		for j := 0; j < n; j++ {
			acc := c0[i*n+j]
			for t := 0; t < k; t++ {
				acc = acc + a[i*k+t]*b[t*n+j]
			}
			if acc == 0 {
				acc = 0
			}
			out[i*n+j] = acc
		}
	}

	copyF32ToJS(s.asUint8View(outJs), out)
}

func main() {
	state := &gemmState{
		u8Ctor: js.Global().Get("Uint8Array"),
	}
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("gemm", js.FuncOf(func(this js.Value, args []js.Value) any {
		state.gemm(args[0], args[1], args[2], args[3], args[4].Int(), args[5].Int(), args[6].Int())
		return nil
	}))
	obj.Set("__dispose", js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
