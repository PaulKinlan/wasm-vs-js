//go:build js && wasm

// image-editing Go / Wasm (Track A) kernels — exact mirror of
// image_kernels.dart, image_kernels.c, and image-editing.wat.
//
// Both kernels (`flood_fill` and `luma_gaussian_pipeline`) run on Go slices the
// images were copied into before timing (stage_flood_fill,
// stage_luma_gaussian_pipeline), as the linear-memory variants run on a copy
// in their memory. The timed entry points flood_fill_staged and
// luma_gaussian_pipeline_staged are Wasm exports; the one-call forms match the
// Dart WasmGC interop signatures and the canonical 9-counter ABI.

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

var (
	// The staged flood_fill input, and the arrays the kernel writes. The
	// output image and the visited mask are in/out arguments: the caller
	// passes the image and a zeroed mask, and the kernel overwrites both. A
	// pristine copy of each is kept to restore from.
	floodSource     []byte
	floodBaseOutput []byte
	floodBaseMask   []byte
	floodOutput     []byte
	floodMask       []byte
	floodStack      []uint32
	floodCounters   [9]uint32
	floodWidth      int
	floodHeight     int
	floodSeedX      int
	floodSeedY      int

	// The staged luma_gaussian_pipeline input, and the arrays the kernel
	// writes.
	pipeSource     []byte
	pipeOutput     []byte
	pipeLuma       []byte
	pipeHorizontal []uint16
	pipeCounters   [9]uint32
	pipeWidth      int
	pipeHeight     int
)

// stageFloodFill copies the image, the output image as passed (a copy of the
// image) and the visited mask as passed (zeroed) into Go memory, and allocates
// the working output, the working mask and the stack. The harness calls it
// once, before timing, the way it writes the image into a linear-memory
// module. The counters argument is not used.
func stageFloodFill(
	sourceJs js.Value,
	outputJs js.Value,
	maskJs js.Value,
	_ js.Value, // countersJs
	width int,
	height int,
	seedX int,
	seedY int,
) {
	pixels := width * height
	rgbaBytes := pixels * 4
	floodSource = make([]byte, rgbaBytes)
	floodBaseOutput = make([]byte, rgbaBytes)
	floodBaseMask = make([]byte, pixels)
	floodOutput = make([]byte, rgbaBytes)
	floodMask = make([]byte, pixels)
	floodStack = make([]uint32, pixels)
	if rgbaBytes > 0 {
		js.CopyBytesToGo(floodSource, sourceJs)
		js.CopyBytesToGo(floodBaseOutput, outputJs)
	}
	if pixels > 0 {
		js.CopyBytesToGo(floodBaseMask, maskJs)
	}
	floodWidth = width
	floodHeight = height
	floodSeedX = seedX
	floodSeedY = seedY
}

// floodFillStaged is the timed entry point: the kernel on the staged data.
// It is a Wasm export, which the page calls directly, like a C export. A
// function published through js.FuncOf is dispatched through wasm_exec.js and
// the Go scheduler on every call; only the entry points that run once go
// that way. The kernel overwrites the output image and the visited mask, so
// each call first restores both, as the harness does for a linear-memory
// module before it calls flood_fill.
//
//go:wasmexport flood_fill_staged
func floodFillStaged() {
	copy(floodOutput, floodBaseOutput)
	copy(floodMask, floodBaseMask)
	floodFill(
		floodSource,
		floodOutput,
		floodMask,
		floodStack,
		&floodCounters,
		floodWidth,
		floodHeight,
		floodSeedX,
		floodSeedY,
	)
}

// readFloodFillOut copies the output image, the visited mask and the counters
// of the last run to the caller, for the output check.
func readFloodFillOut(outputJs, maskJs, countersJs js.Value) {
	if len(floodOutput) > 0 {
		js.CopyBytesToJS(outputJs, floodOutput)
	}
	if len(floodMask) > 0 {
		js.CopyBytesToJS(maskJs, floodMask)
	}
	ctBytes := unsafe.Slice((*byte)(unsafe.Pointer(&floodCounters[0])), len(floodCounters)*4)
	js.CopyBytesToJS(asUint8Array(countersJs), ctBytes)
}

// floodFill is the kernel, a mirror of flood_fill in image_kernels.c.
func floodFill(
	source []byte,
	output []byte,
	mask []byte,
	stack []uint32,
	outCounters *[9]uint32,
	width int,
	height int,
	seedX int,
	seedY int,
) {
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
	*outCounters = counters
}

// stageLumaGaussianPipeline copies the image into Go memory and allocates the
// output image and the luma and horizontal-blur planes. The harness calls it
// once, before timing, the way it writes the image into a linear-memory
// module. The output, luma, horizontal and counters arguments are not used;
// the arrays are sized from width and height.
func stageLumaGaussianPipeline(
	sourceJs js.Value,
	_ js.Value, // outputJs
	_ js.Value, // lumaJs
	_ js.Value, // horizontalJs
	_ js.Value, // countersJs
	width int,
	height int,
) {
	pixels := width * height
	rgbaBytes := pixels * 4
	pipeSource = make([]byte, rgbaBytes)
	pipeOutput = make([]byte, rgbaBytes)
	pipeLuma = make([]byte, pixels)
	pipeHorizontal = make([]uint16, pixels)
	if rgbaBytes > 0 {
		js.CopyBytesToGo(pipeSource, sourceJs)
	}
	pipeWidth = width
	pipeHeight = height
}

// lumaGaussianPipelineStaged is the timed entry point, a Wasm export like
// floodFillStaged. The kernel does not modify the image and overwrites all of
// its outputs, so nothing is restored.
//
//go:wasmexport luma_gaussian_pipeline_staged
func lumaGaussianPipelineStaged() {
	lumaGaussianPipeline(
		pipeSource,
		pipeOutput,
		pipeLuma,
		pipeHorizontal,
		&pipeCounters,
		pipeWidth,
		pipeHeight,
	)
}

// readLumaGaussianPipelineOut copies the output image, the two planes and the
// counters of the last run to the caller, for the output check.
func readLumaGaussianPipelineOut(outputJs, lumaJs, horizontalJs, countersJs js.Value) {
	pixels := len(pipeLuma)
	if len(pipeOutput) > 0 {
		js.CopyBytesToJS(outputJs, pipeOutput)
	}
	if pixels > 0 {
		js.CopyBytesToJS(lumaJs, pipeLuma)
		hBytes := unsafe.Slice((*byte)(unsafe.Pointer(&pipeHorizontal[0])), pixels*2)
		js.CopyBytesToJS(asUint8Array(horizontalJs), hBytes)
	}
	ctBytes := unsafe.Slice((*byte)(unsafe.Pointer(&pipeCounters[0])), len(pipeCounters)*4)
	js.CopyBytesToJS(asUint8Array(countersJs), ctBytes)
}

// lumaGaussianPipeline is the kernel, a mirror of luma_gaussian_pipeline in
// image_kernels.c.
func lumaGaussianPipeline(
	source []byte,
	output []byte,
	luma []byte,
	horizontal []uint16,
	outCounters *[9]uint32,
	width int,
	height int,
) {
	pixels := width * height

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
	*outCounters = counters
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	stageFlood := func(args []js.Value) {
		stageFloodFill(
			args[0],
			args[1],
			args[2],
			args[3],
			args[4].Int(),
			args[5].Int(),
			args[6].Int(),
			args[7].Int(),
		)
	}
	stagePipe := func(args []js.Value) {
		stageLumaGaussianPipeline(
			args[0],
			args[1],
			args[2],
			args[3],
			args[4],
			args[5].Int(),
			args[6].Int(),
		)
	}

	// flood_fill and luma_gaussian_pipeline stage, run and read back in one
	// call, for callers that pass their arrays along. Nothing times them.
	floodFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageFlood(args)
		floodFillStaged()
		readFloodFillOut(args[1], args[2], args[3])
		return nil
	})
	stageFloodFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageFlood(args)
		return nil
	})
	readFloodOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readFloodFillOut(args[0], args[1], args[2])
		return nil
	})
	pipeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stagePipe(args)
		lumaGaussianPipelineStaged()
		readLumaGaussianPipelineOut(args[1], args[2], args[3], args[4])
		return nil
	})
	stagePipeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stagePipe(args)
		return nil
	})
	readPipeOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readLumaGaussianPipelineOut(args[0], args[1], args[2], args[3])
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("flood_fill", floodFn)
	obj.Set("stage_flood_fill", stageFloodFn)
	obj.Set("read_flood_fill_out", readFloodOutFn)
	obj.Set("luma_gaussian_pipeline", pipeFn)
	obj.Set("stage_luma_gaussian_pipeline", stagePipeFn)
	obj.Set("read_luma_gaussian_pipeline_out", readPipeOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	floodFn.Release()
	stageFloodFn.Release()
	readFloodOutFn.Release()
	pipeFn.Release()
	stagePipeFn.Release()
	readPipeOutFn.Release()
	disposeFn.Release()
}
