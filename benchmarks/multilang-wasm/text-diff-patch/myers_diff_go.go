// text-diff-patch Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror of
// myers_diff.dart / myers_diff.c (same prefix/suffix trim, O(ND) forward pass
// with per-d full v-array trace snapshots, same backtrack, same op emission
// order, same counters).

package main

import (
	"syscall/js"
	"unsafe"
)

var uint8ArrayCtor = js.Global().Get("Uint8Array")

func asUint8View(ta js.Value) js.Value {
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func copyU32FromJS(dst []uint32, src js.Value) int {
	if len(dst) == 0 {
		return 0
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&dst[0])), len(dst)*4)
	return js.CopyBytesToGo(raw, asUint8View(src)) / 4
}

func copyU32ToJS(dst js.Value, src []uint32) int {
	if len(src) == 0 {
		return 0
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
	return js.CopyBytesToJS(asUint8View(dst), raw) / 4
}

var (
	// The staged input, and the arrays the kernel writes.
	myersBase    []uint32
	myersTarget  []uint32
	myersOutOp   []uint32
	myersOutX    []uint32
	myersOutY    []uint32
	myersScratch []uint32
	myersOutCap  int

	// What the last run returned and reported.
	myersCount         int
	myersEditDistance  uint32
	myersFrontierSteps uint32
)

// stageMyersDiff copies the two inputs into Go memory and allocates the
// output and scratch arrays. The harness calls it once, before timing, the
// way it writes the inputs into a linear-memory module and lays out that
// module's output and scratch regions. Of the output and scratch arguments
// only the scratch length is used; the outputs hold outCap entries.
func stageMyersDiff(
	baseJs js.Value,
	targetJs js.Value,
	_ js.Value, // outOpJs
	_ js.Value, // outXJs
	_ js.Value, // outYJs
	scratchJs js.Value,
	outCap int,
	_ js.Value, // edJs
	_ js.Value, // fsJs
) {
	baseLen := baseJs.Length()
	targetLen := targetJs.Length()

	if cap(myersBase) < baseLen {
		myersBase = make([]uint32, baseLen)
	} else {
		myersBase = myersBase[:baseLen]
	}
	if cap(myersTarget) < targetLen {
		myersTarget = make([]uint32, targetLen)
	} else {
		myersTarget = myersTarget[:targetLen]
	}
	if baseLen > 0 {
		copyU32FromJS(myersBase, baseJs)
	}
	if targetLen > 0 {
		copyU32FromJS(myersTarget, targetJs)
	}

	if outCap < 0 {
		outCap = 0
	}
	if cap(myersOutOp) < outCap {
		myersOutOp = make([]uint32, outCap)
		myersOutX = make([]uint32, outCap)
		myersOutY = make([]uint32, outCap)
	} else {
		myersOutOp = myersOutOp[:outCap]
		myersOutX = myersOutX[:outCap]
		myersOutY = myersOutY[:outCap]
	}
	myersOutCap = outCap

	scratchLen := scratchJs.Length()
	if cap(myersScratch) < scratchLen {
		myersScratch = make([]uint32, scratchLen)
	} else {
		myersScratch = myersScratch[:scratchLen]
	}
}

// myersDiffStaged is the timed entry point: the kernel on the staged data.
// It is a Wasm export, which the page calls directly, like a C export. A
// function published through js.FuncOf is dispatched through wasm_exec.js and
// the Go scheduler on every call; only the entry points that run once go
// that way. The kernel does not modify its inputs, so nothing is restored.
//
//go:wasmexport myers_diff_staged
func myersDiffStaged() int32 {
	myersCount = myersDiff(
		myersBase,
		myersTarget,
		myersOutOp,
		myersOutX,
		myersOutY,
		myersOutCap,
		myersScratch,
		&myersEditDistance,
		&myersFrontierSteps,
	)
	return int32(myersCount)
}

// readMyersDiffOut copies the edit script and the two counters of the last
// run to the caller, for the output check.
func readMyersDiffOut(outOpJs, outXJs, outYJs, edJs, fsJs js.Value) {
	count := myersCount
	if count > 0 {
		copyU32ToJS(outOpJs, myersOutOp[:count])
		copyU32ToJS(outXJs, myersOutX[:count])
		copyU32ToJS(outYJs, myersOutY[:count])
	}
	edJs.SetIndex(0, myersEditDistance)
	fsJs.SetIndex(0, myersFrontierSteps)
}

// myersDiff is the kernel, a mirror of myers_diff.c.
func myersDiff(
	base []uint32,
	target []uint32,
	outOp []uint32,
	outX []uint32,
	outY []uint32,
	outCap int,
	scratch []uint32,
	outEditDistance *uint32,
	outFrontierSteps *uint32,
) int {
	baseLen := len(base)
	targetLen := len(target)

	prefix := 0
	for prefix < baseLen && prefix < targetLen && base[prefix] == target[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < baseLen-prefix && suffix < targetLen-prefix &&
		base[baseLen-1-suffix] == target[targetLen-1-suffix] {
		suffix++
	}
	n := baseLen - prefix - suffix
	m := targetLen - prefix - suffix
	maxD := n + m
	vstride := 2*maxD + 1
	needScratch := vstride * (maxD + 2)
	if len(scratch) < needScratch {
		scratch = make([]uint32, needScratch)
	}
	v := scratch[:vstride]
	trace := scratch[vstride : vstride+vstride*(maxD+1)]

	count := 0
	editDistance := 0
	frontierSteps := 0

	// Suffix equal ops first (JS push order).
	for index := 0; index < suffix; index++ {
		if count >= outCap {
			break
		}
		outOp[count] = 0
		outX[count] = uint32(baseLen - 1 - index)
		outY[count] = uint32(targetLen - 1 - index)
		count++
	}

	if n == 0 {
		for y := m - 1; y >= 0; y-- {
			if count >= outCap {
				break
			}
			outOp[count] = 2
			outX[count] = uint32(prefix)
			outY[count] = uint32(prefix + y)
			count++
		}
		editDistance = m
	} else if m == 0 {
		for x := n - 1; x >= 0; x-- {
			if count >= outCap {
				break
			}
			outOp[count] = 1
			outX[count] = uint32(prefix + x)
			outY[count] = uint32(prefix)
			count++
		}
		editDistance = n
	} else {
		offset := maxD
		v[offset+1] = 0
		done := false
		for d := 0; d <= maxD && !done; d++ {
			for diag := -d; diag <= d; diag += 2 {
				frontierSteps++
				var x int
				if diag == -d || (diag != d && v[offset+diag-1] < v[offset+diag+1]) {
					x = int(v[offset+diag+1])
				} else {
					x = int(v[offset+diag-1]) + 1
				}
				y := x - diag
				for x < n && y < m && base[prefix+x] == target[prefix+y] {
					x++
					y++
				}
				v[offset+diag] = uint32(x)
				if x >= n && y >= m {
					copy(trace[d*vstride:(d+1)*vstride], v)
					editDistance = d
					done = true
					break
				}
			}
			if !done {
				copy(trace[d*vstride:(d+1)*vstride], v)
			}
		}

		x := n
		y := m
		for d2 := editDistance; d2 > 0; d2-- {
			prior := trace[(d2-1)*vstride : d2*vstride]
			diag := x - y
			down := diag == -d2 || (diag != d2 && prior[offset+diag-1] < prior[offset+diag+1])
			previousK := diag - 1
			if down {
				previousK = diag + 1
			}
			previousX := int(prior[offset+previousK])
			previousY := previousX - previousK
			for x > previousX && y > previousY {
				x--
				y--
				if count >= outCap {
					break
				}
				outOp[count] = 0
				outX[count] = uint32(prefix + x)
				outY[count] = uint32(prefix + y)
				count++
			}
			if down {
				y--
				if count >= outCap {
					break
				}
				outOp[count] = 2
				outX[count] = uint32(prefix + x)
				outY[count] = uint32(prefix + y)
				count++
			} else {
				x--
				if count >= outCap {
					break
				}
				outOp[count] = 1
				outX[count] = uint32(prefix + x)
				outY[count] = uint32(prefix + y)
				count++
			}
		}
	}

	// Prefix equal ops.
	for index := prefix - 1; index >= 0; index-- {
		if count >= outCap {
			break
		}
		outOp[count] = 0
		outX[count] = uint32(index)
		outY[count] = uint32(index)
		count++
	}

	// Reverse the whole script (JS rev.reverse()).
	for i := 0; i < count/2; i++ {
		j := count - 1 - i
		outOp[i], outOp[j] = outOp[j], outOp[i]
		outX[i], outX[j] = outX[j], outX[i]
		outY[i], outY[j] = outY[j], outY[i]
	}

	*outEditDistance = uint32(editDistance)
	*outFrontierSteps = uint32(frontierSteps)
	return count
}

func main() {
	done := make(chan struct{})
	disposed := false

	stage := func(args []js.Value) {
		stageMyersDiff(
			args[0],
			args[1],
			args[2],
			args[3],
			args[4],
			args[5],
			args[6].Int(),
			args[7],
			args[8],
		)
	}

	// myers_diff stages, runs and reads back in one call, for callers that
	// pass their arrays along. Nothing times it.
	myersFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stage(args)
		count := myersDiffStaged()
		readMyersDiffOut(args[2], args[3], args[4], args[7], args[8])
		return count
	})
	stageMyersFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stage(args)
		return nil
	})
	readMyersOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readMyersDiffOut(args[0], args[1], args[2], args[3], args[4])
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
	obj.Set("myers_diff", myersFn)
	obj.Set("stage_myers_diff", stageMyersFn)
	obj.Set("read_myers_diff_out", readMyersOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	myersFn.Release()
	stageMyersFn.Release()
	readMyersOutFn.Release()
	disposeFn.Release()
}
