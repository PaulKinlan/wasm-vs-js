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

func nbodyStep(_ js.Value, args []js.Value) any {
	n := args[11].Int()
	steps := args[12].Int()
	dt := args[13].Float()
	gravity := args[14].Float()
	soft2 := args[15].Float()

	if n <= 0 {
		return nil
	}

	mass := ensureF64(&massBuf, n)
	px := ensureF64(&pxBuf, n)
	py := ensureF64(&pyBuf, n)
	pz := ensureF64(&pzBuf, n)
	vx := ensureF64(&vxBuf, n)
	vy := ensureF64(&vyBuf, n)
	vz := ensureF64(&vzBuf, n)
	ax := ensureF64(&axBuf, n)
	ay := ensureF64(&ayBuf, n)
	az := ensureF64(&azBuf, n)
	out := ensureF64(&outBuf, n*6)

	copyF64FromJS(mass, args[0])
	copyF64FromJS(px, args[1])
	copyF64FromJS(py, args[2])
	copyF64FromJS(pz, args[3])
	copyF64FromJS(vx, args[4])
	copyF64FromJS(vy, args[5])
	copyF64FromJS(vz, args[6])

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

	copy(out[0:n], px)
	copy(out[n:2*n], py)
	copy(out[2*n:3*n], pz)
	copy(out[3*n:4*n], vx)
	copy(out[4*n:5*n], vy)
	copy(out[5*n:6*n], vz)

	copyF64ToJS(args[1], px)
	copyF64ToJS(args[2], py)
	copyF64ToJS(args[3], pz)
	copyF64ToJS(args[4], vx)
	copyF64ToJS(args[5], vy)
	copyF64ToJS(args[6], vz)
	copyF64ToJS(args[7], ax)
	copyF64ToJS(args[8], ay)
	copyF64ToJS(args[9], az)
	copyF64ToJS(args[10], out)
	return nil
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("nbody_step", js.FuncOf(nbodyStep))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)

	<-done
}
