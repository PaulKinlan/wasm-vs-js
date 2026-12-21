//go:build js && wasm

// game-ecs-frame-update Go / Wasm (Track A) kernel — exact mirror of
// ecs_frame_update.dart, ecs_frame_update.c, and engine.js runEcsJavaScript.
//
// The harness copies the fixture into Go memory before timing
// (`stage_run(fixtureJs, resultJs)`), as it writes the fixture into the memory
// of a linear-memory module, times the Wasm export `run_staged()`, and reads
// the result words back with `read_run_out(resultJs)`. `run(fixtureJs,
// resultJs)` does the three in one call, matching the Dart WasmGC interop ABI.
// Result layout: [0]=state digest, [1]=checkpoint digest, [16..28]=counters,
// [29..]=checkpoint collisions, [64..]=checkpoints, [128..]=canonical state.

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	ecsMaxEntities        = 10000
	ecsMaxFrames          = 1000
	ecsGridWidth          = 128
	ecsGridCells          = ecsGridWidth * ecsGridWidth
	ecsCellShift          = 9
	ecsCheckpointInterval = 100
	ecsResultStateOffset  = 128
	ecsMagic              = 0x31435345
	ecsPrime              = 16777619
)

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func ecsMix(hash, value uint32) uint32 {
	return (hash ^ value) * ecsPrime
}

func ecsClampVelocity(v int32) int32 {
	if v < -16 {
		return -16
	}
	if v > 16 {
		return 16
	}
	return v
}

func ecsControlDelta(bits uint32) int32 {
	if bits == 3 {
		return 0
	}
	return int32(bits) - 1
}

func ecsAbs(v int32) int32 {
	if v < 0 {
		return -v
	}
	return v
}

type ecsKernel struct {
	xs             [ecsMaxEntities]int32
	ys             [ecsMaxEntities]int32
	vxs            [ecsMaxEntities]int32
	vys            [ecsMaxEntities]int32
	anims          [ecsMaxEntities]int32
	radii          [ecsMaxEntities]int32
	heads          [ecsGridCells]int32
	next           [ecsMaxEntities]int32
	pairTests      uint32
	collisions     uint32
	stateMutations uint32
}

var (
	// The simulation state the entry point works on, as the statics of
	// ecs_frame_update.c.
	ecs ecsKernel

	// The staged fixture, and the result words the kernel writes.
	ecsInput  []byte
	ecsResult []uint32

	// What the last run returned.
	ecsStatus int
)

// stageRun copies the fixture into Go memory and allocates the result words.
// The harness calls it once, before timing, the way it writes the fixture
// into a linear-memory module. Of the result argument only the length is
// used.
func stageRun(fixtureJs, resultJs js.Value) {
	fixtureLen := fixtureJs.Length()
	if cap(ecsInput) < fixtureLen {
		ecsInput = make([]byte, fixtureLen)
	} else {
		ecsInput = ecsInput[:fixtureLen]
	}
	if fixtureLen > 0 {
		js.CopyBytesToGo(ecsInput, fixtureJs)
	}

	resLen := resultJs.Length()
	if cap(ecsResult) < resLen {
		ecsResult = make([]uint32, resLen)
	} else {
		ecsResult = ecsResult[:resLen]
	}
}

// runStaged is the timed entry point: the kernel on the staged fixture. It is
// a Wasm export, which the page calls directly, like a C export. A function
// published through js.FuncOf is dispatched through wasm_exec.js and the Go
// scheduler on every call; only the entry points that run once go that way.
// The kernel parses the fixture into its own state on every run and does not
// modify the fixture, so nothing is restored.
//
//go:wasmexport run_staged
func runStaged() {
	ecsStatus = ecs.runCore(ecsInput, ecsResult)
}

// readRunOut copies the result words of the last run to the caller, for the
// output check. A run that rejected its fixture wrote none.
func readRunOut(resultJs js.Value) {
	resLen := len(ecsResult)
	if ecsStatus == 0 && resLen > 0 {
		resBytes := unsafe.Slice((*byte)(unsafe.Pointer(&ecsResult[0])), resLen*4)
		js.CopyBytesToJS(asUint8Array(resultJs), resBytes)
	}
}

func (k *ecsKernel) canonicalState(entities int, writeState bool, result []uint32) uint32 {
	var digest uint32 = 0x7f4a7c15
	for entity := 0; entity < entities; entity++ {
		values := [6]uint32{
			uint32(k.xs[entity]),
			uint32(k.ys[entity]),
			uint32(k.vxs[entity]) & 0xff,
			uint32(k.vys[entity]) & 0xff,
			uint32(k.anims[entity]),
			uint32(k.radii[entity]),
		}
		digest = ecsMix(digest, uint32(entity))
		for item := 0; item < 6; item++ {
			v := values[item]
			digest = ecsMix(digest, v)
			if writeState {
				result[ecsResultStateOffset+entity*6+item] = v
			}
		}
	}
	return digest
}

func (k *ecsKernel) processPair(left, right int32) {
	k.pairTests++
	reach := k.radii[left] + k.radii[right]
	dx := k.xs[left] - k.xs[right]
	dy := k.ys[left] - k.ys[right]
	if dx < -reach || dx > reach || dy < -reach || dy > reach {
		return
	}
	leftVx := k.vxs[left]
	leftVy := k.vys[left]
	k.vxs[left] = k.vxs[right]
	k.vys[left] = k.vys[right]
	k.vxs[right] = leftVx
	k.vys[right] = leftVy
	k.collisions++
	k.stateMutations += 4
}

func (k *ecsKernel) processCrossCells(leftCell, rightCell int) {
	left := k.heads[leftCell]
	for left >= 0 {
		right := k.heads[rightCell]
		for right >= 0 {
			k.processPair(left, right)
			right = k.next[right]
		}
		left = k.next[left]
	}
}

// runCore is the kernel, a mirror of run in ecs_frame_update.c: the slices
// are that file's input_bytes (with its length) and result_words.
func (k *ecsKernel) runCore(input []byte, result []uint32) int {
	n := len(input)
	if n < 16 || n > 82000 {
		return 1
	}
	read32 := func(at int) uint32 {
		return uint32(input[at]) | (uint32(input[at+1]) << 8) | (uint32(input[at+2]) << 16) | (uint32(input[at+3]) << 24)
	}
	if read32(0) != ecsMagic {
		return 1
	}
	entities := int(read32(4))
	frames := int(read32(8))
	if entities < 2 || entities > ecsMaxEntities || frames < 1 || frames > ecsMaxFrames {
		return 2
	}
	if n != 16+entities*8+frames {
		return 3
	}
	clear(result)

	offset := 16
	for entity := 0; entity < entities; entity++ {
		k.xs[entity] = int32(uint32(input[offset]) | (uint32(input[offset+1]) << 8))
		k.ys[entity] = int32(uint32(input[offset+2]) | (uint32(input[offset+3]) << 8))
		k.vxs[entity] = int32(int8(input[offset+4]))
		k.vys[entity] = int32(int8(input[offset+5]))
		k.anims[entity] = int32(input[offset+6])
		k.radii[entity] = int32(input[offset+7])
		offset += 8
	}

	traceOffset := 16 + entities*8
	var movementUpdates uint32
	var controlMutations uint32
	var animationUpdates uint32
	var checkpointCount uint32
	var checkpointDigest uint32 = 0x5f356495
	k.pairTests = 0
	k.collisions = 0
	k.stateMutations = 0

	for frame := 0; frame < frames; frame++ {
		control := uint32(input[traceOffset+frame])
		selectedRemainder := frame % 257
		controlX := ecsControlDelta(control & 3)
		controlY := ecsControlDelta((control >> 2) & 3)

		for entity := 0; entity < entities; entity++ {
			if entity%257 == selectedRemainder {
				k.vxs[entity] = ecsClampVelocity(k.vxs[entity] + controlX)
				k.vys[entity] = ecsClampVelocity(k.vys[entity] + controlY)
				controlMutations += 2
				k.stateMutations += 2
			}
			x := k.xs[entity] + k.vxs[entity]
			y := k.ys[entity] + k.vys[entity]
			if x < 0 {
				x = -x
				k.vxs[entity] = -k.vxs[entity]
				k.stateMutations++
			} else if x > 0xffff {
				x = 0x1fffe - x
				k.vxs[entity] = -k.vxs[entity]
				k.stateMutations++
			}
			if y < 0 {
				y = -y
				k.vys[entity] = -k.vys[entity]
				k.stateMutations++
			} else if y > 0xffff {
				y = 0x1fffe - y
				k.vys[entity] = -k.vys[entity]
				k.stateMutations++
			}
			k.xs[entity] = x & 0xffff
			k.ys[entity] = y & 0xffff
			movementUpdates++
			k.stateMutations += 2
		}

		for cell := 0; cell < ecsGridCells; cell++ {
			k.heads[cell] = -1
		}
		for entity := 0; entity < entities; entity++ {
			cell := int((k.ys[entity]>>ecsCellShift)*ecsGridWidth + (k.xs[entity] >> ecsCellShift))
			k.next[entity] = k.heads[cell]
			k.heads[cell] = int32(entity)
		}

		for cellY := 0; cellY < ecsGridWidth; cellY++ {
			for cellX := 0; cellX < ecsGridWidth; cellX++ {
				cell := cellY*ecsGridWidth + cellX
				left := k.heads[cell]
				for left >= 0 {
					right := k.next[left]
					for right >= 0 {
						k.processPair(left, right)
						right = k.next[right]
					}
					left = k.next[left]
				}
				if cellX+1 < ecsGridWidth {
					k.processCrossCells(cell, cell+1)
				}
				if cellY+1 < ecsGridWidth && cellX > 0 {
					k.processCrossCells(cell, cell+ecsGridWidth-1)
				}
				if cellY+1 < ecsGridWidth {
					k.processCrossCells(cell, cell+ecsGridWidth)
				}
				if cellY+1 < ecsGridWidth && cellX+1 < ecsGridWidth {
					k.processCrossCells(cell, cell+ecsGridWidth+1)
				}
			}
		}

		controlAnimation := int32((control >> 4) & 1)
		for entity := 0; entity < entities; entity++ {
			speedClass := (ecsAbs(k.vxs[entity]) + ecsAbs(k.vys[entity])) & 3
			k.anims[entity] = (k.anims[entity] + 1 + speedClass + controlAnimation) & 0xff
			animationUpdates++
			k.stateMutations++
		}

		if (frame+1)%ecsCheckpointInterval == 0 || frame+1 == frames {
			stateDigest := k.canonicalState(entities, false, result)
			at := 64 + int(checkpointCount)*3
			result[at] = uint32(frame + 1)
			result[at+1] = stateDigest
			result[at+2] = k.pairTests
			result[29+int(checkpointCount)] = k.collisions
			checkpointDigest = ecsMix(checkpointDigest, uint32(frame+1))
			checkpointDigest = ecsMix(checkpointDigest, stateDigest)
			checkpointDigest = ecsMix(checkpointDigest, k.pairTests)
			checkpointCount++
		}
	}

	result[0] = k.canonicalState(entities, true, result)
	result[1] = checkpointDigest
	result[16] = uint32(frames)
	result[17] = uint32(entities)
	result[18] = uint32(frames * 3)
	result[19] = movementUpdates
	result[20] = uint32(frames * ecsGridCells)
	result[21] = uint32(frames * ecsGridCells * 5)
	result[22] = uint32(frames * entities)
	result[23] = k.pairTests
	result[24] = k.collisions
	result[25] = animationUpdates
	result[26] = checkpointCount
	result[27] = controlMutations
	result[28] = k.stateMutations
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	// run stages, runs and reads back in one call, for callers that pass
	// their arrays along. Nothing times it.
	runFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageRun(args[0], args[1])
		runStaged()
		readRunOut(args[1])
		return nil
	})
	stageRunFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageRun(args[0], args[1])
		return nil
	})
	readRunOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readRunOut(args[0])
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
	obj.Set("run", runFn)
	obj.Set("stage_run", stageRunFn)
	obj.Set("read_run_out", readRunOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	runFn.Release()
	stageRunFn.Release()
	readRunOutFn.Release()
	disposeFn.Release()
}
