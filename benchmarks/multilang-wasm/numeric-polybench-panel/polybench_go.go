// numeric-polybench-panel Go/Wasm kernel (Track A) — exact mirror of
// polybench.dart, polybench.c, and benchmarks/base/numeric-polybench-panel/workload.js:
// 4 exported sub-kernels: gemm, cholesky, stencil5, jacobi2d (double precision f64).

package main

import (
	"math"
	"sync"
	"syscall/js"
	"unsafe"
)

var (
	uint8ArrayCtor js.Value

	bufA []float64
	bufB []float64
	bufC []float64
)

func ensureF64(buf *[]float64, n int) []float64 {
	if cap(*buf) < n {
		*buf = make([]float64, n)
	} else {
		*buf = (*buf)[:n]
	}
	return *buf
}

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func copyF64FromJS(dst []float64, src js.Value) {
	if len(dst) == 0 {
		return
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&dst[0])), len(dst)*8)
	js.CopyBytesToGo(raw, asUint8Array(src))
}

func copyF64ToJS(dst js.Value, src []float64) {
	if len(src) == 0 {
		return
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*8)
	js.CopyBytesToJS(asUint8Array(dst), raw)
}

func gemm(_ js.Value, args []js.Value) any {
	ni := args[3].Int()
	nj := args[4].Int()
	nk := args[5].Int()
	alpha := args[6].Float()
	beta := args[7].Float()

	a := ensureF64(&bufA, ni*nk)
	b := ensureF64(&bufB, nk*nj)
	c := ensureF64(&bufC, ni*nj)

	copyF64FromJS(a, args[0])
	copyF64FromJS(b, args[1])
	copyF64FromJS(c, args[2])

	for i := 0; i < ni; i++ {
		for j := 0; j < nj; j++ {
			c[i*nj+j] *= beta
		}
		for k := 0; k < nk; k++ {
			aik := a[i*nk+k]
			for j := 0; j < nj; j++ {
				c[i*nj+j] += alpha * aik * b[k*nj+j]
			}
		}
	}

	copyF64ToJS(args[2], c)
	return nil
}

func cholesky(_ js.Value, args []js.Value) any {
	n := args[1].Int()
	a := ensureF64(&bufA, n*n)
	copyF64FromJS(a, args[0])

	for i := 0; i < n; i++ {
		for j := 0; j < i; j++ {
			for k := 0; k < j; k++ {
				a[i*n+j] -= a[i*n+k] * a[j*n+k]
			}
			a[i*n+j] /= a[j*n+j]
		}
		for k := 0; k < i; k++ {
			a[i*n+i] -= a[i*n+k] * a[i*n+k]
		}
		aii := a[i*n+i]
		if !(aii > 0.0) {
			copyF64ToJS(args[0], a)
			return 0
		}
		a[i*n+i] = math.Sqrt(aii)
		for j := i + 1; j < n; j++ {
			a[i*n+j] = 0.0
		}
	}

	copyF64ToJS(args[0], a)
	return 1
}

func stencil5(_ js.Value, args []js.Value) any {
	n := args[2].Int()
	nn := n * n
	a := ensureF64(&bufA, nn)
	out := ensureF64(&bufB, nn)

	copyF64FromJS(a, args[0])
	copyF64FromJS(out, args[1])

	for i := 1; i < n-1; i++ {
		for j := 1; j < n-1; j++ {
			p := i*n + j
			out[p] = 0.2 * (a[p] + a[p-1] + a[p+1] + a[p-n] + a[p+n])
		}
	}

	copyF64ToJS(args[1], out)
	return nil
}

func jacobi2d(_ js.Value, args []js.Value) any {
	n := args[2].Int()
	timesteps := args[3].Int()
	nn := n * n
	a := ensureF64(&bufA, nn)
	b := ensureF64(&bufB, nn)

	copyF64FromJS(a, args[0])
	copyF64FromJS(b, args[1])

	for t := 0; t < timesteps; t++ {
		for i := 1; i < n-1; i++ {
			for j := 1; j < n-1; j++ {
				p := i*n + j
				b[p] = 0.2 * (a[p] + a[p-1] + a[p+1] + a[p-n] + a[p+n])
			}
		}
		for i := 1; i < n-1; i++ {
			for j := 1; j < n-1; j++ {
				p := i*n + j
				a[p] = 0.2 * (b[p] + b[p-1] + b[p+1] + b[p-n] + b[p+n])
			}
		}
	}

	copyF64ToJS(args[0], a)
	copyF64ToJS(args[1], b)
	return nil
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("gemm", js.FuncOf(gemm))
	obj.Set("cholesky", js.FuncOf(cholesky))
	obj.Set("stencil5", js.FuncOf(stencil5))
	obj.Set("jacobi2d", js.FuncOf(jacobi2d))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)

	<-done
}
