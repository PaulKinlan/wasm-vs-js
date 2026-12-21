// ml-quantized-image-inference Go / Wasm (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of int8_resnet_infer.c and int8_resnet_infer.dart.
//
// Runs a quantized int8 residual CNN (3x3 stride-2 conv1 -> 3x3 stride-1
// conv2a -> 3x3 stride-1 conv2b with skip connection -> 8x8 GAP -> 10-class
// dense layer) over a batch of 16x16x3 int8 images and returns the FNV-1a
// digest over all logits and predicted classes.
//
// The harness calls stage_int8_resnet_infer(...) once and times
// int8_resnet_infer_staged(): the kernel runs on Go arrays the images and the
// weights were copied into before timing, as the linear-memory C/C++/Rust
// variants run on a copy in their memory.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	maxImages  = 200
	imgW       = 16
	imgH       = 16
	imgC       = 3
	imgBytes   = imgW * imgH * imgC
	maxInput   = maxImages * imgBytes
	featW      = 8
	featH      = 8
	featC      = 8
	featBytes  = featW * featH * featC
	numClasses = 10

	offConv1W      = 0
	offConv1B      = 216
	offConv2aW     = 224
	offConv2aB     = 800
	offConv2bW     = 808
	offConv2bB     = 1384
	offDenseW      = 1392
	offDenseB      = 1472
	weightsBufSize = 1536
)

type int8ResnetState struct {
	u8Ctor js.Value

	// The staged images, weights and image count.
	inputBuf   [maxInput]int8
	weightsBuf [weightsBufSize]int8
	numImages  int

	// The arrays the kernel works in, as the statics of int8_resnet_infer.c.
	featBufA [featBytes]int8
	featBufB [featBytes]int8
	featBufC [featBytes]int8
	acc      [featC]int32
	gap      [featC]int32
}

var state int8ResnetState

func (s *int8ResnetState) asUint8View(v js.Value) js.Value {
	return s.u8Ctor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func clampReluI8(x int32) int8 {
	if x <= 0 {
		return 0
	}
	if x >= 127 {
		return 127
	}
	return int8(x)
}

func conv13x3S2(img, w []int8, acc []int32, imgOff int, out []int8) {
	for oy := 0; oy < featH; oy++ {
		for ox := 0; ox < featW; ox++ {
			for oc := 0; oc < featC; oc++ {
				acc[oc] = int32(w[offConv1B+oc]) << 4
			}
			for ky := 0; ky < 3; ky++ {
				iy := oy*2 + ky - 1
				if iy < 0 || iy >= imgH {
					continue
				}
				for kx := 0; kx < 3; kx++ {
					ix := ox*2 + kx - 1
					if ix < 0 || ix >= imgW {
						continue
					}
					pxOff := imgOff + (iy*imgW+ix)*imgC
					wkOff := offConv1W + ((ky*3+kx)*imgC)*featC
					for ic := 0; ic < imgC; ic++ {
						v := int32(img[pxOff+ic])
						wRow := wkOff + ic*featC
						for oc := 0; oc < featC; oc++ {
							acc[oc] += v * int32(w[wRow+oc])
						}
					}
				}
			}
			dstOff := (oy*featW + ox) * featC
			for oc := 0; oc < featC; oc++ {
				out[dstOff+oc] = clampReluI8(acc[oc] >> 8)
			}
		}
	}
}

func conv3x3S1Relu(src, w []int8, acc []int32, wOff, bOff int, out []int8) {
	for oy := 0; oy < featH; oy++ {
		for ox := 0; ox < featW; ox++ {
			for oc := 0; oc < featC; oc++ {
				acc[oc] = int32(w[bOff+oc]) << 4
			}
			for ky := 0; ky < 3; ky++ {
				iy := oy + ky - 1
				if iy < 0 || iy >= featH {
					continue
				}
				for kx := 0; kx < 3; kx++ {
					ix := ox + kx - 1
					if ix < 0 || ix >= featW {
						continue
					}
					pxOff := (iy*featW + ix) * featC
					wkOff := wOff + ((ky*3+kx)*featC)*featC
					for ic := 0; ic < featC; ic++ {
						v := int32(src[pxOff+ic])
						wRow := wkOff + ic*featC
						for oc := 0; oc < featC; oc++ {
							acc[oc] += v * int32(w[wRow+oc])
						}
					}
				}
			}
			dstOff := (oy*featW + ox) * featC
			for oc := 0; oc < featC; oc++ {
				out[dstOff+oc] = clampReluI8(acc[oc] >> 8)
			}
		}
	}
}

func conv3x3S1SkipRelu(src, skip, w []int8, acc []int32, wOff, bOff int, out []int8) {
	for oy := 0; oy < featH; oy++ {
		for ox := 0; ox < featW; ox++ {
			for oc := 0; oc < featC; oc++ {
				acc[oc] = int32(w[bOff+oc]) << 4
			}
			for ky := 0; ky < 3; ky++ {
				iy := oy + ky - 1
				if iy < 0 || iy >= featH {
					continue
				}
				for kx := 0; kx < 3; kx++ {
					ix := ox + kx - 1
					if ix < 0 || ix >= featW {
						continue
					}
					pxOff := (iy*featW + ix) * featC
					wkOff := wOff + ((ky*3+kx)*featC)*featC
					for ic := 0; ic < featC; ic++ {
						v := int32(src[pxOff+ic])
						wRow := wkOff + ic*featC
						for oc := 0; oc < featC; oc++ {
							acc[oc] += v * int32(w[wRow+oc])
						}
					}
				}
			}
			pos := (oy*featW + ox) * featC
			for oc := 0; oc < featC; oc++ {
				out[pos+oc] = clampReluI8((acc[oc] >> 8) + int32(skip[pos+oc]))
			}
		}
	}
}

// stage copies the images and the weights into Go memory and remembers the
// image count. The harness calls it once, before timing, the way it writes
// both into a linear-memory module.
func (s *int8ResnetState) stage(imagesJs, weightsJs js.Value, numImages int) {
	s.numImages = numImages
	if numImages > maxImages {
		numImages = maxImages
	}
	if numImages < 0 {
		numImages = 0
	}

	imgBytesTotal := numImages * imgBytes
	if imgBytesTotal > 0 {
		dst := unsafe.Slice((*byte)(unsafe.Pointer(&s.inputBuf[0])), imgBytesTotal)
		js.CopyBytesToGo(dst, s.asUint8View(imagesJs))
	}
	wLen := weightsJs.Get("byteLength").Int()
	if wLen > weightsBufSize {
		wLen = weightsBufSize
	}
	if wLen > 0 {
		dst := unsafe.Slice((*byte)(unsafe.Pointer(&s.weightsBuf[0])), wLen)
		js.CopyBytesToGo(dst, s.asUint8View(weightsJs))
	}
}

// int8ResnetInferStaged is the timed entry point: the kernel on the staged
// images and weights. It is a Wasm export, which the page calls directly,
// like a C export. A function published through js.FuncOf is dispatched
// through wasm_exec.js and the Go scheduler on every call; only the entry
// points that run once go that way.
//
//go:wasmexport int8_resnet_infer_staged
func int8ResnetInferStaged() uint32 {
	return int8ResnetInfer(
		state.inputBuf[:],
		state.weightsBuf[:],
		state.featBufA[:],
		state.featBufB[:],
		state.featBufC[:],
		state.acc[:],
		state.gap[:],
		state.numImages,
	)
}

// int8ResnetInfer is the kernel, a mirror of int8_resnet_infer.c. convAcc is
// the accumulator array of the three convolutions.
func int8ResnetInfer(input, w, fA, fB, fC []int8, convAcc, gap []int32, numImages int) uint32 {
	if numImages > maxImages {
		numImages = maxImages
	}
	if numImages < 0 {
		numImages = 0
	}

	digest := uint32(2166136261)

	for img := 0; img < numImages; img++ {
		conv13x3S2(input, w, convAcc, img*imgBytes, fA)
		conv3x3S1Relu(fA, w, convAcc, offConv2aW, offConv2aB, fB)
		conv3x3S1SkipRelu(fB, fA, w, convAcc, offConv2bW, offConv2bB, fC)

		for c := 0; c < featC; c++ {
			sum := int32(0)
			for p := 0; p < featW*featH; p++ {
				sum += int32(fC[p*featC+c])
			}
			gap[c] = sum >> 6
		}

		bestClass := 0
		bestLogit := int32(0)

		for oc := 0; oc < numClasses; oc++ {
			acc := int32(w[offDenseB+oc]) << 4
			dwOff := offDenseW + oc*featC
			for ic := 0; ic < featC; ic++ {
				acc += gap[ic] * int32(w[dwOff+ic])
			}
			u := uint32(acc)
			digest = (digest ^ (u & 0xFF)) * 16777619
			digest = (digest ^ ((u >> 8) & 0xFF)) * 16777619
			digest = (digest ^ ((u >> 16) & 0xFF)) * 16777619
			digest = (digest ^ ((u >> 24) & 0xFF)) * 16777619

			if oc == 0 || acc > bestLogit {
				bestLogit = acc
				bestClass = oc
			}
		}

		digest = (digest ^ uint32(bestClass)) * 16777619
	}

	return digest
}

func main() {
	state.u8Ctor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	// int8_resnet_infer stages and runs in one call, for callers that pass
	// their arrays along. Nothing times it.
	inferFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		state.stage(args[0], args[1], args[2].Int())
		return int8ResnetInferStaged()
	})
	stageFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		state.stage(args[0], args[1], args[2].Int())
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("int8_resnet_infer", inferFn)
	obj.Set("stage_int8_resnet_infer", stageFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	inferFn.Release()
	stageFn.Release()
	disposeFn.Release()
}
