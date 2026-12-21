// vdom-diff-patch Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror of
// vdom_kernel.dart / vdom_kernel.c.
//
// Generates the frozen 1,000-node treeA + treeB from SplitMix64 seed
// 3976273958, applies 250 edits (100 reorder / 100 attr / 50 text), diffs
// treeA vs treeB, and computes FNV-1a digests for canonical treeB
// (0x1a95add3) and the canonical sorted patch stream (0x7a3771a0).
//
// Results (u32 words written to caller-provided Uint32Array):
//   [0] patches (=250)  [1] op1 (=50)  [2] op2 (=100)  [3] op6 (=100)
//   [4] treeB_fnv (=0x1a95add3)        [5] patch_fnv (=0x7a3771a0)

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	nodeCount     = 1000
	textThreshold = 333
	maxChildren   = 3
)

var uint8ArrayCtor = js.Global().Get("Uint8Array")

func asUint8View(ta js.Value) js.Value {
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func copyU32ToJS(dst js.Value, src []uint32) int {
	if len(src) == 0 {
		return 0
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
	return js.CopyBytesToJS(asUint8View(dst), raw) / 4
}

type vdomKernel struct {
	smState uint64

	aTag        [nodeCount]int16
	aKey        [nodeCount]int16
	aAttrKey    [nodeCount]int16
	aAttrVal    [nodeCount]int16
	aTextId     [nodeCount]int16
	aChildCount [nodeCount]uint16
	aChildren   [nodeCount * maxChildren]uint16

	bTag        [nodeCount]int16
	bKey        [nodeCount]int16
	bAttrKey    [nodeCount]int16
	bAttrVal    [nodeCount]int16
	bTextId     [nodeCount]int16
	bChildCount [nodeCount]uint16
	bChildren   [nodeCount * maxChildren]uint16

	items  [nodeCount]uint16
	chosen [nodeCount]uint16

	fnvState uint32
	op1      int
	op2      int
	op6      int
	results  [6]uint32
}

var globalKernel = &vdomKernel{}

func (k *vdomKernel) nextUint32() uint32 {
	k.smState += 0x9e3779b97f4a7c15
	z := k.smState
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	z = z ^ (z >> 31)
	return uint32(z)
}

func (k *vdomKernel) nextIntRange(minVal, maxVal int) int {
	span := uint32(maxVal - minVal + 1)
	return minVal + int(k.nextUint32()%span)
}

func (k *vdomKernel) fnvReset() {
	k.fnvState = 0x811c9dc5
}

func (k *vdomKernel) fnvMixByte(b byte) {
	k.fnvState = (k.fnvState ^ uint32(b)) * 0x01000193
}

func (k *vdomKernel) fnvMixU16(v uint16) {
	k.fnvMixByte(byte(v & 0xff))
	k.fnvMixByte(byte(v >> 8))
}

func (k *vdomKernel) fnvMixI16(v int16) {
	u := uint16(v)
	k.fnvMixByte(byte(u & 0xff))
	k.fnvMixByte(byte(u >> 8))
}

func (k *vdomKernel) generateTreeA() {
	k.aTag[0] = 0
	k.aKey[0] = -1
	k.aAttrKey[0] = 0
	k.aAttrVal[0] = 1
	k.aTextId[0] = -1
	k.aChildCount[0] = 0
	for id := 1; id < nodeCount; id++ {
		parentId := (id - 1) / 3
		isText := false
		if id > textThreshold {
			isText = k.nextIntRange(0, 4) == 0
		}
		var tag int16
		if isText {
			tag = -1
		} else {
			tag = int16(k.nextIntRange(0, 6))
		}
		keyGate := k.nextIntRange(0, 4)
		var key int16 = -1
		if keyGate == 0 {
			key = int16(k.nextIntRange(100, 999))
		}
		var attrKey int16 = -1
		var attrVal int16 = -1
		var textId int16 = -1
		if isText {
			textId = int16(k.nextIntRange(0, 100))
		} else {
			attrKey = int16(k.nextIntRange(0, 15))
			attrVal = int16(k.nextIntRange(0, 50))
		}
		k.aTag[id] = tag
		k.aKey[id] = key
		k.aAttrKey[id] = attrKey
		k.aAttrVal[id] = attrVal
		k.aTextId[id] = textId
		k.aChildCount[id] = 0
		pcc := int(k.aChildCount[parentId])
		k.aChildren[parentId*maxChildren+pcc] = uint16(id)
		k.aChildCount[parentId] = uint16(pcc + 1)
	}
}

func (k *vdomKernel) shuffle(length int) {
	for i := length - 1; i > 0; i-- {
		j := k.nextIntRange(0, i)
		k.items[i], k.items[j] = k.items[j], k.items[i]
	}
}

func (k *vdomKernel) filterShuffle(predicate, take int) int {
	length := 0
	for id := 0; id < nodeCount; id++ {
		var keep bool
		if predicate == 0 {
			keep = k.bChildCount[id] >= 2
		} else if predicate == 1 {
			keep = k.bTag[id] != -1
		} else {
			keep = k.bTag[id] == -1
		}
		if keep {
			k.items[length] = uint16(id)
			length++
		}
	}
	k.shuffle(length)
	limit := length
	if take < limit {
		limit = take
	}
	for i := 0; i < limit; i++ {
		k.chosen[i] = k.items[i]
	}
	return limit
}

func (k *vdomKernel) cloneAToB() {
	for id := 0; id < nodeCount; id++ {
		k.bTag[id] = k.aTag[id]
		k.bKey[id] = k.aKey[id]
		k.bAttrKey[id] = k.aAttrKey[id]
		k.bAttrVal[id] = k.aAttrVal[id]
		k.bTextId[id] = k.aTextId[id]
		cc := int(k.aChildCount[id])
		k.bChildCount[id] = uint16(cc)
		base := id * maxChildren
		for c := 0; c < cc; c++ {
			k.bChildren[base+c] = k.aChildren[base+c]
		}
	}
}

func (k *vdomKernel) mixTreeBDfs(id int) {
	k.fnvMixU16(uint16(id))
	k.fnvMixI16(k.bTag[id])
	k.fnvMixI16(k.bKey[id])
	k.fnvMixI16(k.bAttrKey[id])
	k.fnvMixI16(k.bAttrVal[id])
	k.fnvMixI16(k.bTextId[id])
	cc := int(k.bChildCount[id])
	k.fnvMixU16(uint16(cc))
	base := id * maxChildren
	for c := 0; c < cc; c++ {
		k.fnvMixU16(k.bChildren[base+c])
	}
	for c := 0; c < cc; c++ {
		k.mixTreeBDfs(int(k.bChildren[base+c]))
	}
}

func (k *vdomKernel) childrenDiffer(id int) bool {
	cc := int(k.bChildCount[id])
	if int(k.aChildCount[id]) != cc {
		return true
	}
	base := id * maxChildren
	for c := 0; c < cc; c++ {
		if k.aChildren[base+c] != k.bChildren[base+c] {
			return true
		}
	}
	return false
}

func (k *vdomKernel) diffAndMixPatchStream() {
	op1 := 0
	op2 := 0
	op6 := 0
	// op 1: text updates
	for id := 0; id < nodeCount; id++ {
		if k.bTag[id] == -1 && k.aTextId[id] != k.bTextId[id] {
			op1++
			k.fnvMixByte(1)
			k.fnvMixU16(uint16(id))
			k.fnvMixI16(k.bTextId[id])
			k.fnvMixI16(-1)
			k.fnvMixI16(-1)
			k.fnvMixI16(-1)
		}
	}
	// op 2: attribute set
	for id := 0; id < nodeCount; id++ {
		if k.bTag[id] != -1 && (k.aAttrKey[id] != k.bAttrKey[id] || k.aAttrVal[id] != k.bAttrVal[id]) {
			op2++
			k.fnvMixByte(2)
			k.fnvMixU16(uint16(id))
			k.fnvMixI16(-1)
			k.fnvMixI16(k.bAttrKey[id])
			k.fnvMixI16(k.bAttrVal[id])
			k.fnvMixI16(-1)
		}
	}
	// op 6: child reorder
	for id := 0; id < nodeCount; id++ {
		if k.bTag[id] != -1 && k.childrenDiffer(id) {
			op6++
			cc := int(k.bChildCount[id])
			k.fnvMixByte(6)
			k.fnvMixU16(uint16(id))
			k.fnvMixI16(int16(cc))
			k.fnvMixI16(-1)
			k.fnvMixI16(-1)
			k.fnvMixI16(int16(cc))
			k.fnvMixU16(uint16(cc))
			base := id * maxChildren
			for c := 0; c < cc; c++ {
				k.fnvMixU16(k.bChildren[base+c])
			}
		}
	}
	k.op1 = op1
	k.op2 = op2
	k.op6 = op6
}

func (k *vdomKernel) runVdomDiffTrace() uint32 {
	// Phase 1: generate treeA and clone to treeB
	k.smState = 3976273958
	k.generateTreeA()
	k.cloneAToB()

	// Phase 2: apply 250 frozen edits to treeB
	reorderCount := k.filterShuffle(0, 100)
	for i := 0; i < reorderCount; i++ {
		id := int(k.chosen[i])
		cc := int(k.bChildCount[id])
		if cc >= 2 {
			base := id * maxChildren
			first := k.bChildren[base]
			for c := 0; c < cc-1; c++ {
				k.bChildren[base+c] = k.bChildren[base+c+1]
			}
			k.bChildren[base+cc-1] = first
		}
	}
	attrCount := k.filterShuffle(1, 100)
	for i := 0; i < attrCount; i++ {
		id := int(k.chosen[i])
		k.bAttrVal[id] = (k.bAttrVal[id] + 17) % 100
	}
	textCount := k.filterShuffle(2, 50)
	for i := 0; i < textCount; i++ {
		id := int(k.chosen[i])
		k.bTextId[id] = (k.bTextId[id] + 31) % 100
	}

	// Phase 3: diff treeA against treeB and hash both treeB and patches
	k.fnvReset()
	k.mixTreeBDfs(0)
	treeBFnv := k.fnvState

	k.fnvReset()
	k.diffAndMixPatchStream()
	patchFnv := k.fnvState
	patches := k.op1 + k.op2 + k.op6

	k.results[0] = uint32(patches)
	k.results[1] = uint32(k.op1)
	k.results[2] = uint32(k.op2)
	k.results[3] = uint32(k.op6)
	k.results[4] = treeBFnv
	k.results[5] = patchFnv
	return uint32(patches)
}

//go:wasmexport vdom_diff_trace_staged
func vdomDiffTraceStaged() uint32 {
	return globalKernel.runVdomDiffTrace()
}

//go:wasmexport vdom_diff_trace_out
func vdomDiffTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func (k *vdomKernel) vdomDiffTrace(resultsJs js.Value) int {
	patches := k.runVdomDiffTrace()
	copyU32ToJS(resultsJs, k.results[:])
	return int(patches)
}

func main() {
	done := make(chan struct{})
	disposed := false

	stageFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		return nil
	})
	legacyFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		return globalKernel.vdomDiffTrace(args[0])
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_vdom_diff_trace", stageFn)
	obj.Set("vdom_diff_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
