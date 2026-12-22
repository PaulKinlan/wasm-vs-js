// simulation-nbody-cloth Go/Wasm kernel (Track A) — exact mirror of nbody.dart
// and nbody.c: O(N^2) pairwise gravitational accelerations (IEEE-754 f64,
// 1/sqrt formulation, i-outer / j-inner loop order) plus the leapfrog
// Kick-Drift-Kick integrator.

package main

import (
	"math"
	"sync"
	"syscall/js"
	"unsafe"
)

var (
	uint8ArrayCtor js.Value

	massBuf []float64
	px0Buf  []float64
	py0Buf  []float64
	pz0Buf  []float64
	vx0Buf  []float64
	vy0Buf  []float64
	vz0Buf  []float64
	pxBuf   []float64
	pyBuf   []float64
	pzBuf   []float64
	vxBuf   []float64
	vyBuf   []float64
	vzBuf   []float64
	axBuf   []float64
	ayBuf   []float64
	azBuf   []float64
	outBuf  []float64

	stagedN       int
	stagedSteps   int
	stagedDt      float64
	stagedGravity float64
	stagedSoft2   float64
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

func stageNbodyStep(_ js.Value, args []js.Value) any {
	n := args[11].Int()
	stagedN = n
	stagedSteps = args[12].Int()
	stagedDt = args[13].Float()
	stagedGravity = args[14].Float()
	stagedSoft2 = args[15].Float()
	if n <= 0 {
		return nil
	}
	mass := ensureF64(&massBuf, n)
	px0 := ensureF64(&px0Buf, n)
	py0 := ensureF64(&py0Buf, n)
	pz0 := ensureF64(&pz0Buf, n)
	vx0 := ensureF64(&vx0Buf, n)
	vy0 := ensureF64(&vy0Buf, n)
	vz0 := ensureF64(&vz0Buf, n)
	ensureF64(&pxBuf, n)
	ensureF64(&pyBuf, n)
	ensureF64(&pzBuf, n)
	ensureF64(&vxBuf, n)
	ensureF64(&vyBuf, n)
	ensureF64(&vzBuf, n)
	ensureF64(&axBuf, n)
	ensureF64(&ayBuf, n)
	ensureF64(&azBuf, n)
	ensureF64(&outBuf, n*6)

	copyF64FromJS(mass, args[0])
	copyF64FromJS(px0, args[1])
	copyF64FromJS(py0, args[2])
	copyF64FromJS(pz0, args[3])
	copyF64FromJS(vx0, args[4])
	copyF64FromJS(vy0, args[5])
	copyF64FromJS(vz0, args[6])
	return nil
}

//go:wasmexport nbody_step_staged
func nbodyStepStaged() {
	n := stagedN
	if n <= 0 {
		return
	}
	steps := stagedSteps
	dt := stagedDt
	gravity := stagedGravity
	soft2 := stagedSoft2
	mass := massBuf[:n]
	px := pxBuf[:n]
	py := pyBuf[:n]
	pz := pzBuf[:n]
	vx := vxBuf[:n]
	vy := vyBuf[:n]
	vz := vzBuf[:n]
	ax := axBuf[:n]
	ay := ayBuf[:n]
	az := azBuf[:n]

	copy(px, px0Buf[:n])
	copy(py, py0Buf[:n])
	copy(pz, pz0Buf[:n])
	copy(vx, vx0Buf[:n])
	copy(vy, vy0Buf[:n])
	copy(vz, vz0Buf[:n])

	accelerations := func() {
		for i := 0; i < n; i++ {
			var sx, sy, sz float64
			x, y, z := px[i], py[i], pz[i]
			for j := 0; j < n; j++ {
				if i == j {
					continue
				}
				dx := px[j] - x
				dy := py[j] - y
				dz := pz[j] - z
				inv := 1.0 / math.Sqrt(dx*dx+dy*dy+dz*dz+soft2)
				scale := gravity * mass[j] * inv * inv * inv
				sx += dx * scale
				sy += dy * scale
				sz += dz * scale
			}
			ax[i] = sx
			ay[i] = sy
			az[i] = sz
		}
	}

	accelerations()
	for step := 1; step <= steps; step++ {
		for i := 0; i < n; i++ {
			vx[i] += ax[i] * dt * 0.5
			vy[i] += ay[i] * dt * 0.5
			vz[i] += az[i] * dt * 0.5
			px[i] += vx[i] * dt
			py[i] += vy[i] * dt
			pz[i] += vz[i] * dt
		}
		accelerations()
		for i := 0; i < n; i++ {
			vx[i] += ax[i] * dt * 0.5
			vy[i] += ay[i] * dt * 0.5
			vz[i] += az[i] * dt * 0.5
		}
	}
	out := outBuf[:n*6]
	copy(out[0:n], px)
	copy(out[n:2*n], py)
	copy(out[2*n:3*n], pz)
	copy(out[3*n:4*n], vx)
	copy(out[4*n:5*n], vy)
	copy(out[5*n:6*n], vz)
}

func readNbodyStepOut(_ js.Value, args []js.Value) any {
	n := stagedN
	if n <= 0 {
		return nil
	}
	copyF64ToJS(args[0], pxBuf[:n])
	copyF64ToJS(args[1], pyBuf[:n])
	copyF64ToJS(args[2], pzBuf[:n])
	copyF64ToJS(args[3], vxBuf[:n])
	copyF64ToJS(args[4], vyBuf[:n])
	copyF64ToJS(args[5], vzBuf[:n])
	copyF64ToJS(args[6], outBuf[:n*6])
	return nil
}

func nbodyStep(this js.Value, args []js.Value) any {
	stageNbodyStep(this, args)
	nbodyStepStaged()
	if stagedN > 0 {
		readNbodyStepOut(this, []js.Value{args[1], args[2], args[3], args[4], args[5], args[6], args[10]})
		copyF64ToJS(args[7], axBuf[:stagedN])
		copyF64ToJS(args[8], ayBuf[:stagedN])
		copyF64ToJS(args[9], azBuf[:stagedN])
	}
	return nil
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("stage_nbody_step", js.FuncOf(stageNbodyStep))
	obj.Set("read_nbody_step_out", js.FuncOf(readNbodyStepOut))
	obj.Set("nbody_step", js.FuncOf(nbodyStep))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)

	<-done
}
