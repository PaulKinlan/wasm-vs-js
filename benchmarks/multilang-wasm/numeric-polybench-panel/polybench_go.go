// numeric-polybench-panel Go/Wasm kernel (Track A) — exact mirror of
// polybench.dart, polybench.c, and benchmarks/base/numeric-polybench-panel/workload.js:
// 4 exported sub-kernels: gemm, cholesky, stencil5, jacobi2d (double precision f64).
//
// The harness stages the arrays of gemm, cholesky and jacobi2d once
// (stage_gemm, stage_cholesky, stage_jacobi2d) and times gemm_staged,
// cholesky_staged and jacobi2d_staged: the kernels run on Go slices the
// inputs were copied into before timing, as the linear-memory C/C++/Rust
// variants run on arrays in their memory.

package main

import (
	"math"
	"sync"
	"syscall/js"
	"unsafe"
)

var (
	uint8ArrayCtor js.Value

	// Buffers of stencil5, which the harness does not time: it copies its
	// arrays in and out on every call.
	bufA []float64
	bufB []float64

	// The staged GEMM arrays and scalars. gemm updates c in place: gemmC is
	// the array it runs on, gemmBaseC the staged c it is restored from.
	gemmA     []float64
	gemmB     []float64
	gemmBaseC []float64
	gemmC     []float64
	gemmNi    int
	gemmNj    int
	gemmNk    int
	gemmAlpha float64
	gemmBeta  float64

	// The staged Cholesky matrix, and the array the factorization runs on.
	choleskyBaseA []float64
	choleskyA     []float64
	choleskyN     int

	// The staged Jacobi grids, and the arrays the sweeps run on.
	jacobiBaseA []float64
	jacobiBaseB []float64
	jacobiA     []float64
	jacobiB     []float64
	jacobiN     int
	jacobiSteps int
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

// stageGemm copies the three arrays into Go memory and remembers the
// scalars. The harness calls it once, before timing, the way it writes the
// arrays into a linear-memory module.
func stageGemm(aJs, bJs, cJs js.Value, ni, nj, nk int, alpha, beta float64) {
	gemmA = make([]float64, ni*nk)
	gemmB = make([]float64, nk*nj)
	gemmBaseC = make([]float64, ni*nj)
	gemmC = make([]float64, ni*nj)
	gemmNi, gemmNj, gemmNk = ni, nj, nk
	gemmAlpha, gemmBeta = alpha, beta

	copyF64FromJS(gemmA, aJs)
	copyF64FromJS(gemmB, bJs)
	copyF64FromJS(gemmBaseC, cJs)
}

// gemmStaged is the timed entry point. gemm updates c in place, so each call
// first restores the staged c, as the harness copies c into a linear-memory
// module before it calls gemm. It is a Wasm export, which the page calls
// directly, like a C export. A function published through js.FuncOf is
// dispatched through wasm_exec.js and the Go scheduler on every call; only
// the entry points that run once go that way.
//
//go:wasmexport gemm_staged
func gemmStaged() {
	copy(gemmC, gemmBaseC)
	gemm(gemmA, gemmB, gemmC, gemmNi, gemmNj, gemmNk, gemmAlpha, gemmBeta)
}

// readGemmOut copies the last result to the caller, for the output check.
func readGemmOut(cJs js.Value) {
	copyF64ToJS(cJs, gemmC)
}

// gemm is the kernel, a mirror of gemm in polybench.c.
func gemm(a, b, c []float64, ni, nj, nk int, alpha, beta float64) {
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
}

// stageCholesky copies the matrix into Go memory. The harness calls it once,
// before timing.
func stageCholesky(aJs js.Value, n int) {
	choleskyBaseA = make([]float64, n*n)
	choleskyA = make([]float64, n*n)
	choleskyN = n

	copyF64FromJS(choleskyBaseA, aJs)
}

// choleskyStaged is the timed entry point, a Wasm export like gemmStaged.
// cholesky works in place, so each call first restores the staged matrix, as
// the harness copies it into a linear-memory module before it calls cholesky.
//
//go:wasmexport cholesky_staged
func choleskyStaged() int32 {
	copy(choleskyA, choleskyBaseA)
	return int32(cholesky(choleskyA, choleskyN))
}

// readCholeskyOut copies the last result to the caller, for the output check.
func readCholeskyOut(aJs js.Value) {
	copyF64ToJS(aJs, choleskyA)
}

// cholesky is the kernel, a mirror of cholesky in polybench.c.
func cholesky(a []float64, n int) int {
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
			return 0
		}
		a[i*n+i] = math.Sqrt(aii)
		for j := i + 1; j < n; j++ {
			a[i*n+j] = 0.0
		}
	}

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

// stageJacobi2d copies the two grids into Go memory and remembers the
// scalars. The harness calls it once, before timing.
func stageJacobi2d(aJs, bJs js.Value, n, timesteps int) {
	nn := n * n
	jacobiBaseA = make([]float64, nn)
	jacobiBaseB = make([]float64, nn)
	jacobiA = make([]float64, nn)
	jacobiB = make([]float64, nn)
	jacobiN, jacobiSteps = n, timesteps

	copyF64FromJS(jacobiBaseA, aJs)
	copyF64FromJS(jacobiBaseB, bJs)
}

// jacobi2dStaged is the timed entry point, a Wasm export like gemmStaged.
// jacobi2d overwrites both grids, so each call first restores the staged
// grids, as the harness copies both into a linear-memory module before it
// calls jacobi2d.
//
//go:wasmexport jacobi2d_staged
func jacobi2dStaged() {
	copy(jacobiA, jacobiBaseA)
	copy(jacobiB, jacobiBaseB)
	jacobi2d(jacobiA, jacobiB, jacobiN, jacobiSteps)
}

// readJacobi2dOut copies the last result to the caller, for the output check.
func readJacobi2dOut(aJs, bJs js.Value) {
	copyF64ToJS(aJs, jacobiA)
	copyF64ToJS(bJs, jacobiB)
}

// jacobi2d is the kernel, a mirror of jacobi2d in polybench.c.
func jacobi2d(a, b []float64, n, timesteps int) {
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
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	stageGemmArgs := func(args []js.Value) {
		stageGemm(
			args[0],
			args[1],
			args[2],
			args[3].Int(),
			args[4].Int(),
			args[5].Int(),
			args[6].Float(),
			args[7].Float(),
		)
	}

	// gemm, cholesky and jacobi2d stage, run and read back in one call, for
	// callers that pass their arrays along. Nothing times them.
	gemmFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageGemmArgs(args)
		gemmStaged()
		readGemmOut(args[2])
		return nil
	})
	stageGemmFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageGemmArgs(args)
		return nil
	})
	readGemmOutFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		readGemmOut(args[0])
		return nil
	})
	choleskyFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageCholesky(args[0], args[1].Int())
		ok := choleskyStaged()
		readCholeskyOut(args[0])
		return ok
	})
	stageCholeskyFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageCholesky(args[0], args[1].Int())
		return nil
	})
	readCholeskyOutFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		readCholeskyOut(args[0])
		return nil
	})
	stencil5Fn := js.FuncOf(stencil5)
	jacobi2dFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageJacobi2d(args[0], args[1], args[2].Int(), args[3].Int())
		jacobi2dStaged()
		readJacobi2dOut(args[0], args[1])
		return nil
	})
	stageJacobi2dFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageJacobi2d(args[0], args[1], args[2].Int(), args[3].Int())
		return nil
	})
	readJacobi2dOutFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		readJacobi2dOut(args[0], args[1])
		return nil
	})
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("gemm", gemmFn)
	obj.Set("stage_gemm", stageGemmFn)
	obj.Set("read_gemm_out", readGemmOutFn)
	obj.Set("cholesky", choleskyFn)
	obj.Set("stage_cholesky", stageCholeskyFn)
	obj.Set("read_cholesky_out", readCholeskyOutFn)
	obj.Set("stencil5", stencil5Fn)
	obj.Set("jacobi2d", jacobi2dFn)
	obj.Set("stage_jacobi2d", stageJacobi2dFn)
	obj.Set("read_jacobi2d_out", readJacobi2dOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	gemmFn.Release()
	stageGemmFn.Release()
	readGemmOutFn.Release()
	choleskyFn.Release()
	stageCholeskyFn.Release()
	readCholeskyOutFn.Release()
	stencil5Fn.Release()
	jacobi2dFn.Release()
	stageJacobi2dFn.Release()
	readJacobi2dOutFn.Release()
	disposeFn.Release()
}
