//go:build js && wasm

// image-editing Go / Wasm (Track A) kernels — exact mirror of
// image_kernels.dart, image_kernels.c, and image-editing.wat.
//
// Exports both `flood_fill` and `luma_gaussian_pipeline` matching the Dart
// WasmGC interop signatures and canonical 9-counter ABI.

package main

import (
	"syscall/js"
	"unsafe"
)

const floodThreshold = 12

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func absdiff(left, right byte) int {
	if left >= right {
		return int(left - right)
	}
	return int(right - left)
}

type imageKernels struct {
	source     []byte
	output     []byte
	mask       []byte
	stack      []uint32
	luma       []byte
	horizontal []uint16
}

func (k *imageKernels) floodFill(this js.Value, args []js.Value) any {
	sourceJs := args[0]
	outputJs := args[1]
	maskJs := args[2]
	countersJs := args[3]
	width := args[4].Int()
	height := args[5].Int()
	seedX := args[6].Int()
	seedY := args[7].Int()

	pixels := width * height
	rgbaBytes := pixels * 4
	if rgbaBytes > len(k.source) {
		k.source = make([]byte, rgbaBytes)
	}
	if rgbaBytes > len(k.output) {
		k.output = make([]byte, rgbaBytes)
	}
	if pixels > len(k.mask) {
		k.mask = make([]byte, pixels)
	}
	if pixels > len(k.stack) {
		k.stack = make([]uint32, pixels)
	}

	source := k.source[:rgbaBytes]
	output := k.output[:rgbaBytes]
	mask := k.mask[:pixels]
	stack := k.stack[:pixels]

	if rgbaBytes > 0 {
		js.CopyBytesToGo(source, sourceJs)
		js.CopyBytesToGo(output, outputJs)
	}
	if pixels > 0 {
		js.CopyBytesToGo(mask, maskJs)
	}

	var operations, readBytes, writeBytes uint32
	var visitedPixels, changedPixels, neighborTests uint32
	var stackPushes, stackPops, maxFrontier, stackSize uint32

	seedIndex := seedY*width + seedX
	seedOffset := seedIndex * 4
	seedR := source[seedOffset]
	seedG := source[seedOffset+1]
	seedB := source[seedOffset+2]
	seedA := source[seedOffset+3]
	readBytes = 4
	operations = 4

	if seedR != 34 || seedG != 139 || seedB != 230 || seedA != 191 {
		push := func(index int) {
			mask[index] = 1
			stack[stackSize] = uint32(index)
			stackSize++
			stackPushes++
			writeBytes += 5
			if stackSize > maxFrontier {
				maxFrontier = stackSize
			}
		}
		tryPush := func(index int) {
			neighborTests++
			operations++
			readBytes++
			if mask[index] == 0 {
				push(index)
			}
		}

		push(seedIndex)
		for stackSize != 0 {
			stackSize--
			index := int(stack[stackSize])
			stackPops++
			visitedPixels++
			readBytes += 8
			offset := index * 4

			maximum := absdiff(source[offset], seedR)
			difference := absdiff(source[offset+1], seedG)
			if difference > maximum {
				maximum = difference
			}
			difference = absdiff(source[offset+2], seedB)
			if difference > maximum {
				maximum = difference
			}
			difference = absdiff(source[offset+3], seedA)
			if difference > maximum {
				maximum = difference
			}
			operations += 8

			if maximum <= floodThreshold {
				output[offset] = 34
				output[offset+1] = 139
				output[offset+2] = 230
				output[offset+3] = 191
				changedPixels++
				writeBytes += 4

				x := index % width
				y := index / width
				if y > 0 {
					tryPush(index - width)
				}
				if x+1 < width {
					tryPush(index + 1)
				}
				if y+1 < height {
					tryPush(index + width)
				}
				if x > 0 {
					tryPush(index - 1)
				}
			}
		}
	}

	var counters [9]uint32
	counters[0] = operations
	counters[1] = readBytes
	counters[2] = writeBytes
	counters[3] = visitedPixels
	counters[4] = changedPixels
	counters[5] = neighborTests
	counters[6] = stackPushes
	counters[7] = stackPops
	counters[8] = maxFrontier

	if rgbaBytes > 0 {
		js.CopyBytesToJS(outputJs, output)
	}
	if pixels > 0 {
		js.CopyBytesToJS(maskJs, mask)
	}
	ctBytes := unsafe.Slice((*byte)(unsafe.Pointer(&counters[0])), len(counters)*4)
	js.CopyBytesToJS(asUint8Array(countersJs), ctBytes)
	return nil
}

func (k *imageKernels) lumaGaussianPipeline(this js.Value, args []js.Value) any {
	sourceJs := args[0]
	outputJs := args[1]
	lumaJs := args[2]
	horizontalJs := args[3]
	countersJs := args[4]
	width := args[5].Int()
	height := args[6].Int()

	pixels := width * height
	rgbaBytes := pixels * 4
	if rgbaBytes > len(k.source) {
		k.source = make([]byte, rgbaBytes)
	}
	if rgbaBytes > len(k.output) {
		k.output = make([]byte, rgbaBytes)
	}
	if pixels > len(k.luma) {
		k.luma = make([]byte, pixels)
	}
	if pixels > len(k.horizontal) {
		k.horizontal = make([]uint16, pixels)
	}

	source := k.source[:rgbaBytes]
	output := k.output[:rgbaBytes]
	luma := k.luma[:pixels]
	horizontal := k.horizontal[:pixels]

	if rgbaBytes > 0 {
		js.CopyBytesToGo(source, sourceJs)
	}

	// Integer luma: (77R + 150G + 29B + 128) >> 8.
	for index := 0; index < pixels; index++ {
		offset := index * 4
		luma[index] = byte((77*int(source[offset]) + 150*int(source[offset+1]) + 29*int(source[offset+2]) + 128) >> 8)
	}

	for index := 0; index < pixels; index++ {
		x := index % width
		left := index - 1
		if x == 0 {
			left = index
		}
		right := index + 1
		if x+1 >= width {
			right = index
		}
		horizontal[index] = uint16(luma[left]) + 2*uint16(luma[index]) + uint16(luma[right])
	}

	for index := 0; index < pixels; index++ {
		y := index / width
		top := index - width
		if y == 0 {
			top = index
		}
		bottom := index + width
		if y+1 >= height {
			bottom = index
		}
		value := byte((uint32(horizontal[top]) + 2*uint32(horizontal[index]) + uint32(horizontal[bottom]) + 8) >> 4)
		offset := index * 4
		output[offset] = value
		output[offset+1] = value
		output[offset+2] = value
		output[offset+3] = source[offset+3]
	}

	var counters [9]uint32
	counters[0] = uint32(pixels * 19)
	counters[1] = uint32(pixels * 13)
	counters[2] = uint32(pixels * 7)
	counters[3] = uint32(pixels)

	if rgbaBytes > 0 {
		js.CopyBytesToJS(outputJs, output)
	}
	if pixels > 0 {
		js.CopyBytesToJS(lumaJs, luma)
		hBytes := unsafe.Slice((*byte)(unsafe.Pointer(&horizontal[0])), pixels*2)
		js.CopyBytesToJS(asUint8Array(horizontalJs), hBytes)
	}
	ctBytes := unsafe.Slice((*byte)(unsafe.Pointer(&counters[0])), len(counters)*4)
	js.CopyBytesToJS(asUint8Array(countersJs), ctBytes)
	return nil
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	kernels := &imageKernels{}
	obj := js.Global().Get("Object").New()
	obj.Set("flood_fill", js.FuncOf(kernels.floodFill))
	obj.Set("luma_gaussian_pipeline", js.FuncOf(kernels.lumaGaussianPipeline))
	obj.Set("__dispose", js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
