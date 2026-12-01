// ml-dense-mlp Go / Wasm (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of mlp_forward.c and mlp_forward.dart: strict f32 linear layers
// (f32.mul + f32.add) and the frozen f64 GELU-tanh activation with exponent-bit
// pow2 scaling and +0.0 signed-zero normalization.

package main

import (
	"math"
	"sync"
	"syscall/js"
	"unsafe"
)

const ln2 = 0.6931471805599453

var expCoeffs = [13]float64{
	1.0, 1.0, 0.5, 0.16666666666666666, 0.041666666666666664,
	0.008333333333333333, 0.001388888888888889, 0.0001984126984126984,
	0.0000248015873015873, 0.0000027557319223985893,
	0.0000002755731922398589, 0.000000025052108385441718,
	0.00000000208767569878681,
}

func pow2Exact(k int) float64 {
	bits := uint64(k+1023) << 52
	return math.Float64frombits(bits)
}

func frozenExp(x float64) float64 {
	if math.IsNaN(x) {
		return x
	}
	if x > 709.7827 {
		return math.Inf(1)
	}
	if x < -708.39 {
		return 0.0
	}
	k := math.Floor(x/ln2 + 0.5)
	r := x - k*ln2
	p := expCoeffs[12]
	for i := 11; i >= 0; i-- {
		p = p*r + expCoeffs[i]
	}
	return p * pow2Exact(int(k))
}

func frozenTanh(x float64) float64 {
	if math.IsNaN(x) {
		return x
	}
	if x >= 9.011 {
		return 1.0
	}
	if x <= -9.011 {
		return -1.0
	}
	return 1.0 - 2.0/(frozenExp(2.0*x)+1.0)
}

func geluFrozenF64(p float64) float64 {
	inner := 0.7978845608028654 * (p + 0.044715*((p*p)*p))
	return 0.5 * p * (1.0 + frozenTanh(inner))
}

type mlpState struct {
	u8Ctor js.Value
	x      []float32
	w      []float32
	bias   []float32
	sA     []float32
	sB     []float32
	y      []float32
}

func (s *mlpState) asUint8View(v js.Value) js.Value {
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

func (s *mlpState) mlpForward(
	xJs, wJs, biasJs, scratchAJs, scratchBJs, yJs js.Value,
	batch, width, hiddenLayers int,
) {
	if batch <= 0 || width <= 0 || hiddenLayers < 0 {
		return
	}
	layers := hiddenLayers + 1
	actLen := batch * width
	wLen := layers * width * width
	bLen := layers * width

	s.x = ensureF32(s.x, actLen)
	s.w = ensureF32(s.w, wLen)
	s.bias = ensureF32(s.bias, bLen)
	s.sA = ensureF32(s.sA, actLen)
	s.sB = ensureF32(s.sB, actLen)
	s.y = ensureF32(s.y, actLen)

	copyF32FromJS(s.x, s.asUint8View(xJs))
	copyF32FromJS(s.w, s.asUint8View(wJs))
	copyF32FromJS(s.bias, s.asUint8View(biasJs))

	w := s.w
	bias := s.bias
	input := s.x

	for layer := 0; layer < layers; layer++ {
		var out []float32
		if layer == layers-1 {
			out = s.y
		} else if layer%2 == 0 {
			out = s.sA
		} else {
			out = s.sB
		}

		wOff := layer * width * width
		bOff := layer * width
		for bi := 0; bi < batch; bi++ {
			for o := 0; o < width; o++ {
				acc := bias[bOff+o]
				for i := 0; i < width; i++ {
					acc = acc + input[bi*width+i]*w[wOff+i*width+o]
				}
				if acc == 0 {
					acc = 0
				}
				out[bi*width+o] = acc
			}
		}

		if layer < layers-1 {
			for idx := 0; idx < actLen; idx++ {
				v := float32(geluFrozenF64(float64(out[idx])))
				if v == 0 {
					v = 0
				}
				out[idx] = v
			}
		}
		input = out
	}

	copyF32ToJS(s.asUint8View(yJs), s.y)
}

func main() {
	state := &mlpState{
		u8Ctor: js.Global().Get("Uint8Array"),
	}
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("mlp_forward", js.FuncOf(func(this js.Value, args []js.Value) any {
		state.mlpForward(
			args[0], args[1], args[2], args[3], args[4], args[5],
			args[6].Int(), args[7].Int(), args[8].Int(),
		)
		return nil
	}))
	obj.Set("__dispose", js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
