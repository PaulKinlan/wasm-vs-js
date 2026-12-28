//go:build js && wasm

// dom-keyed-list-mutation Go / Wasm (Bundled GC) Track A kernel — exact mirror
// of keyed_list_kernel.c & keyed_list_kernel.dart.
//
// Generates the frozen 2,000-action trace from seed 0x1a2b3c4d, applies keyed
// insert/remove/swap/update/move over a 1,000-item flat list, writes
// [patchesCount, textMutations, finalItemCount, finalKeySum] into `resultsJs`,
// and returns finalKeySum (oracle: 1853, 375, 1059, 520890).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	initialItems = 1000
	listActions  = 2000
	itemsMax     = 4900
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

type keyedListKernels struct {
	items   [itemsMax]int32
	results [4]uint32
	seed    uint32
}

func (k *keyedListKernels) randNext() float64 {
	k.seed ^= k.seed << 13
	k.seed ^= uint32(int32(k.seed) >> 17)
	k.seed ^= k.seed << 5
	return float64(k.seed) / 4294967296.0
}

var globalKernel = &keyedListKernels{}

func (k *keyedListKernels) runKeyedListTrace() uint32 {
	count := initialItems
	for i := 0; i < initialItems; i++ {
		k.items[i] = int32(i)
	}

	k.seed = 0x1a2b3c4d
	var patches uint32
	var textMutations uint32

	for a := 0; a < listActions; a++ {
		op := int(k.randNext() * 5.0)
		key := int32(k.randNext() * 1000.0)
		targetKey := int(k.randNext() * 1000.0)
		k.randNext() // discard text rng draw

		if op == 0 {
			if count < itemsMax {
				k.items[count] = key
				count++
				patches++
			}
		} else if op == 1 {
			idx := -1
			for i := 0; i < count; i++ {
				if k.items[i] == key {
					idx = i
					break
				}
			}
			if idx >= 0 {
				for i := idx; i < count-1; i++ {
					k.items[i] = k.items[i+1]
				}
				count--
				patches++
			}
		} else if op == 2 {
			if count >= 2 {
				idx1 := int(key) % count
				idx2 := targetKey % count
				k.items[idx1], k.items[idx2] = k.items[idx2], k.items[idx1]
				patches += 2
			}
		} else if op == 3 {
			idx := -1
			for i := 0; i < count; i++ {
				if k.items[i] == key {
					idx = i
					break
				}
			}
			if idx >= 0 {
				textMutations++
			}
		} else if op == 4 {
			if count >= 2 {
				idx := -1
				for i := 0; i < count; i++ {
					if k.items[i] == key {
						idx = i
						break
					}
				}
				if idx >= 0 {
					moved := k.items[idx]
					for i := idx; i < count-1; i++ {
						k.items[i] = k.items[i+1]
					}
					count--
					targetIdx := targetKey % count
					for i := count; i > targetIdx; i-- {
						k.items[i] = k.items[i-1]
					}
					k.items[targetIdx] = moved
					count++
					patches++
				}
			}
		}
	}

	var keySum uint32
	for i := 0; i < count; i++ {
		keySum += uint32(k.items[i])
	}
	k.results[0] = patches
	k.results[1] = textMutations
	k.results[2] = uint32(count)
	k.results[3] = keySum
	return keySum
}

//go:wasmexport keyed_list_trace_staged
func keyedListTraceStaged() uint32 {
	return globalKernel.runKeyedListTrace()
}

//go:wasmexport keyed_list_trace_out
func keyedListTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func stageKeyedListTrace(_ js.Value, _ []js.Value) any {
	return nil
}

func (k *keyedListKernels) keyedListTrace(_ js.Value, args []js.Value) any {
	keySum := k.runKeyedListTrace()
	copyU32ToJS(args[0], k.results[:])
	return keySum
}

func main() {
	done := make(chan struct{})
	var closeOnce sync.Once

	stageFn := js.FuncOf(stageKeyedListTrace)
	legacyFn := js.FuncOf(globalKernel.keyedListTrace)
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_keyed_list_trace", stageFn)
	obj.Set("keyed_list_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
