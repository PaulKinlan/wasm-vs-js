// ml-gemm Go / Wasm (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of gemm.c and gemm.dart: C = C0 + A * B, strict f32
// left-to-right accumulation in frozen ascending i/j/k order with +0.0
// signed-zero normalization.
//
// The harness calls stage_gemm(...) once and times gemm_staged(): the kernel
// runs on Go slices the inputs were copied into before timing, as the
// linear-memory C/C++/Rust variants run on a copy in their memory.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

type gemmState struct {
	u8Ctor js.Value

	// The staged inputs and dimensions, and the array the product goes to.
	a   []float32
	b   []float32
	c0  []float32
	out []float32
	m   int
	n   int
	k   int
}

var state gemmState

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

// stage copies the inputs into Go memory and allocates the output. The
// harness calls it once, before timing, the way it writes the inputs into a
// linear-memory module.
func (s *gemmState) stage(aJs, bJs, c0Js js.Value, m, n, k int) {
	if m <= 0 || n <= 0 || k < 0 {
		m, n, k = 0, 0, 0
	}
	s.a = ensureF32(s.a, m*k)
	s.b = ensureF32(s.b, k*n)
	s.c0 = ensureF32(s.c0, m*n)
	s.out = ensureF32(s.out, m*n)
	s.m, s.n, s.k = m, n, k

	copyF32FromJS(s.a, s.asUint8View(aJs))
	copyF32FromJS(s.b, s.asUint8View(bJs))
	copyF32FromJS(s.c0, s.asUint8View(c0Js))
}

// gemmStaged is the timed entry point: the kernel on the staged inputs. It is
// a Wasm export, which the page calls directly, like a C export. A function
// published through js.FuncOf is dispatched through wasm_exec.js and the Go
// scheduler on every call; only the entry points that run once go that way.
//
//go:wasmexport gemm_staged
func gemmStaged() {
	gemm(state.a, state.b, state.c0, state.out, state.m, state.n, state.k)
}

// readOut copies the last product to the caller, for the output check.
func (s *gemmState) readOut(outJs js.Value) {
	copyF32ToJS(s.asUint8View(outJs), s.out)
}

// gemm is the kernel, a mirror of gemm.c.
func gemm(a, b, c0, out []float32, m, n, k int) {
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
}

func main() {
	state.u8Ctor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	// gemm stages, runs and reads back in one call, for callers that pass
	// their arrays along. Nothing times it. The output array in the argument
	// list of gemm and stage_gemm is only written by read_gemm_out.
	gemmFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		state.stage(args[0], args[1], args[2], args[4].Int(), args[5].Int(), args[6].Int())
		gemmStaged()
		state.readOut(args[3])
		return nil
	})
	stageFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		state.stage(args[0], args[1], args[2], args[4].Int(), args[5].Int(), args[6].Int())
		return nil
	})
	readOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		state.readOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("gemm", gemmFn)
	obj.Set("stage_gemm", stageFn)
	obj.Set("read_gemm_out", readOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	gemmFn.Release()
	stageFn.Release()
	readOutFn.Release()
	disposeFn.Release()
}
