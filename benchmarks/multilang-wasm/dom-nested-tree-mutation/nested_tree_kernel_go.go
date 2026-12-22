//go:build js && wasm

// dom-nested-tree-mutation Go / Wasm (Bundled GC) Track A kernel — exact mirror
// of nested_tree_kernel.c & nested_tree_kernel.dart.
//
// Generates the frozen 1,200-action trace from seed 0x5e6f7788, mutates a
// 500-node tree via insert_child/remove_node/move_subtree/update_attr/
// replace_node, writes [totalMutations, attrUpdates, finalNodeCount,
// finalNodeIdSum] into `resultsJs`, and returns finalNodeIdSum
// (oracle: 644, 199, 495, 272047).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	initialNodes  = 500
	treeActions   = 1200
	maxNodes      = 2000
	parentMissing = -2
	parentRoot    = -1
)

var uint8ArrayCtor = js.Global().Get("Uint8Array")

func asUint8Array(v js.Value) js.Value {
	if v.InstanceOf(uint8ArrayCtor) {
		return v
	}
	buf := v.Get("buffer")
	if buf.IsUndefined() {
		return uint8ArrayCtor.New(v)
	}
	return uint8ArrayCtor.New(buf, v.Get("byteOffset"), v.Get("byteLength"))
}

func copyU32ToJS(dst js.Value, src []uint32) {
	if len(src) == 0 {
		return
	}
	u8 := asUint8Array(dst)
	if u8.Get("byteLength").Int() == 0 {
		return
	}
	srcBytes := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
	js.CopyBytesToJS(u8, srcBytes)
}

type nestedTreeKernels struct {
	parent  [maxNodes]int32
	results [4]uint32
	seed    uint32
}

func (k *nestedTreeKernels) randNext() float64 {
	k.seed ^= k.seed << 13
	k.seed ^= uint32(int32(k.seed) >> 17)
	k.seed ^= k.seed << 5
	return float64(k.seed) / 4294967296.0
}

var globalKernel = &nestedTreeKernels{}

func (k *nestedTreeKernels) runNestedTreeTrace() uint32 {
	for i := 0; i < maxNodes; i++ {
		k.parent[i] = parentMissing
	}
	k.parent[0] = parentRoot
	for i := 1; i < initialNodes; i++ {
		k.parent[i] = int32((i - 1) / 3)
	}
	nodeCount := uint32(initialNodes)

	k.seed = 0x5e6f7788
	var totalMutations uint32
	var attrUpdates uint32

	for a := 0; a < treeActions; a++ {
		op := int(k.randNext() * 5.0)
		targetID := int(k.randNext() * 400.0)
		parentID := int(k.randNext() * 400.0)
		k.randNext() // attrName
		k.randNext() // attrValue
		actionID := a + 500

		if op == 0 {
			if parentID < maxNodes && k.parent[parentID] != parentMissing {
				if actionID < maxNodes && k.parent[actionID] == parentMissing {
					k.parent[actionID] = int32(parentID)
					nodeCount++
					totalMutations++
				}
			}
		} else if op == 1 {
			if targetID > 0 && targetID < maxNodes && k.parent[targetID] != parentMissing {
				k.parent[targetID] = parentMissing
				nodeCount--
				totalMutations++
			}
		} else if op == 2 {
			if targetID > 0 &&
				targetID < maxNodes &&
				k.parent[targetID] != parentMissing &&
				parentID < maxNodes &&
				k.parent[parentID] != parentMissing &&
				targetID != parentID {
				k.parent[targetID] = int32(parentID)
				totalMutations++
			}
		} else if op == 3 {
			if targetID < maxNodes && k.parent[targetID] != parentMissing {
				attrUpdates++
			}
		} else if op == 4 {
			if targetID > 0 && targetID < maxNodes && k.parent[targetID] != parentMissing {
				totalMutations++
			}
		}
	}

	var idSum uint32
	for i := uint32(0); i < maxNodes; i++ {
		if k.parent[i] != parentMissing {
			idSum += i
		}
	}
	k.results[0] = totalMutations
	k.results[1] = attrUpdates
	k.results[2] = nodeCount
	k.results[3] = idSum
	return idSum
}

//go:wasmexport nested_tree_trace_staged
func nestedTreeTraceStaged() uint32 {
	return globalKernel.runNestedTreeTrace()
}

//go:wasmexport nested_tree_trace_out
func nestedTreeTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func stageNestedTreeTrace(_ js.Value, _ []js.Value) any {
	return nil
}

func (k *nestedTreeKernels) nestedTreeTrace(_ js.Value, args []js.Value) any {
	idSum := k.runNestedTreeTrace()
	copyU32ToJS(args[0], k.results[:])
	return idSum
}

func main() {
	done := make(chan struct{})
	var closeOnce sync.Once

	stageFn := js.FuncOf(stageNestedTreeTrace)
	legacyFn := js.FuncOf(globalKernel.nestedTreeTrace)
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_nested_tree_trace", stageFn)
	obj.Set("nested_tree_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
