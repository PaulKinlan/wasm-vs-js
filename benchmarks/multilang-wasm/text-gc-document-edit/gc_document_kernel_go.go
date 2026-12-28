// text-gc-document-edit Go (GOOS=js GOARCH=wasm) Track A kernel — mirrors
// gc_document_kernel.dart on Go's bundled GC heap.
//
// Representation:
// The document is expressed as a real heap-allocated *docNode pointer graph on
// Go's bundled GC heap (3,590 *docNode allocations: 256 initial + 3,334
// inserted, of which 3,333 are dropped on delete by clearing the last strong
// reference in the handle table and sibling links). Same parse, same edits,
// same canonical DFS traversal, bit-identical counters and FNV-1a digest
// (0x6acfb345).

package main

import (
	"syscall/js"
	"unsafe"
)

const maxSlots = 4096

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

type docNode struct {
	id          int
	labelOff    int
	labelHexLen int
	parent      *docNode
	firstChild  *docNode
	prevSibling *docNode
	nextSibling *docNode
	childCount  int
}

type gcDocumentKernel struct {
	fixture    []byte
	off        int
	end        int
	fnv        uint32
	slots      [maxSlots]*docNode
	fixtureLen int
	results    [8]uint32
}

var globalKernel = &gcDocumentKernel{}

func (k *gcDocumentKernel) fnvMixByte(b byte) {
	k.fnv = (k.fnv ^ uint32(b)) * 0x01000193
}

func (k *gcDocumentKernel) fnvMixU32(v uint32) {
	k.fnvMixByte(byte(v & 0xff))
	k.fnvMixByte(byte((v >> 8) & 0xff))
	k.fnvMixByte(byte((v >> 16) & 0xff))
	k.fnvMixByte(byte((v >> 24) & 0xff))
}

func isDigit(c byte) bool {
	return c >= 0x30 && c <= 0x39
}

func hexVal(c byte) byte {
	if c >= 0x30 && c <= 0x39 {
		return c - 0x30
	}
	if c >= 0x61 && c <= 0x66 {
		return c - 0x61 + 10
	}
	return c - 0x41 + 10
}

func (k *gcDocumentKernel) readInt() int {
	neg := false
	if k.off < k.end && k.fixture[k.off] == '-' {
		neg = true
		k.off++
	}
	v := 0
	for k.off < k.end && isDigit(k.fixture[k.off]) {
		v = v*10 + int(k.fixture[k.off]-'0')
		k.off++
	}
	if neg {
		return -v
	}
	return v
}

func (k *gcDocumentKernel) skipLine() {
	for k.off < k.end && k.fixture[k.off] != '\n' {
		k.off++
	}
	if k.off < k.end {
		k.off++
	}
}

func (k *gcDocumentKernel) readHeaderCount() int {
	for k.off < k.end && k.fixture[k.off] != '\t' {
		k.off++
	}
	if k.off < k.end {
		k.off++
	}
	c := k.readInt()
	k.skipLine()
	return c
}

func (k *gcDocumentKernel) readHexSpanEnd() {
	for k.off < k.end && k.fixture[k.off] != '\t' && k.fixture[k.off] != '\n' {
		k.off++
	}
}

func linkAfter(parent, anchor, node *docNode) {
	if anchor == nil {
		oldHead := parent.firstChild
		node.nextSibling = oldHead
		node.prevSibling = nil
		if oldHead != nil {
			oldHead.prevSibling = node
		}
		parent.firstChild = node
	} else {
		oldNext := anchor.nextSibling
		node.nextSibling = oldNext
		node.prevSibling = anchor
		if oldNext != nil {
			oldNext.prevSibling = node
		}
		anchor.nextSibling = node
	}
	parent.childCount++
}

func insertAtPosition(parent *docNode, position int, node *docNode) {
	if position == 0 {
		linkAfter(parent, nil, node)
		return
	}
	cur := parent.firstChild
	idx := 0
	for idx < position-1 && cur != nil {
		cur = cur.nextSibling
		idx++
	}
	linkAfter(parent, cur, node)
}

func spliceOut(node *docNode) {
	par := node.parent
	p := node.prevSibling
	n := node.nextSibling
	if p == nil {
		par.firstChild = n
	} else {
		p.nextSibling = n
	}
	if n != nil {
		n.prevSibling = p
	}
	node.prevSibling = nil
	node.nextSibling = nil
	par.childCount--
}

func (k *gcDocumentKernel) dfsMix(node *docNode) {
	k.fnvMixU32(uint32(node.id))
	byteLen := node.labelHexLen / 2
	k.fnvMixU32(uint32(byteLen))
	off := node.labelOff
	for i := 0; i < byteLen; i++ {
		hi := k.fixture[off+i*2]
		lo := k.fixture[off+i*2+1]
		k.fnvMixByte((hexVal(hi) << 4) | hexVal(lo))
	}
	k.fnvMixU32(uint32(node.childCount))
	for c := node.firstChild; c != nil; c = c.nextSibling {
		k.dfsMix(c)
	}
}

func (k *gcDocumentKernel) stageGcDocumentEditTrace(fixtureJs js.Value, fixtureLen int) {
	if fixtureLen < 0 {
		fixtureLen = 0
	}
	if cap(k.fixture) < fixtureLen {
		k.fixture = make([]byte, fixtureLen)
	} else {
		k.fixture = k.fixture[:fixtureLen]
	}
	if fixtureLen > 0 {
		js.CopyBytesToGo(k.fixture, fixtureJs)
	}
	k.fixtureLen = fixtureLen
}

func (k *gcDocumentKernel) runGcDocumentEditTrace() int32 {
	k.off = 0
	k.end = k.fixtureLen

	// Drop every node from any previous run so the whole previous graph becomes garbage.
	clear(k.slots[:])

	k.skipLine() // format line
	initialCount := k.readHeaderCount()
	k.readHeaderCount() // operations count

	childInsertions := 0
	childRemovals := 0
	parentWrites := 0
	nodeCount := 0

	// Initial rows: "N\t<id>\t<parentId>\t<position>\t<hexLabel>\n"
	for i := 0; i < initialCount; i++ {
		k.off += 2 // skip 'N' + '\t'
		id := k.readInt()
		k.off++ // skip '\t'
		parentId := k.readInt()
		k.off++ // skip '\t'
		position := k.readInt()
		k.off++ // skip '\t'
		labelOff := k.off
		k.readHexSpanEnd()
		labelHexLen := k.off - labelOff
		k.skipLine()

		node := &docNode{
			id:          id,
			labelOff:    labelOff,
			labelHexLen: labelHexLen,
		}
		k.slots[id] = node
		if parentId != -1 {
			parent := k.slots[parentId]
			node.parent = parent
			insertAtPosition(parent, position, node)
			childInsertions++
			parentWrites++
		}
		nodeCount++
	}

	inserts := 0
	deletes := 0
	reparents := 0

	for k.off < k.end {
		tag := k.fixture[k.off]
		if tag == '\n' {
			k.off++
			continue
		}
		k.off += 2 // skip tag + '\t'
		if tag == 'I' {
			id := k.readInt()
			k.off++
			parentId := k.readInt()
			k.off++
			position := k.readInt()
			k.off++
			labelOff := k.off
			k.readHexSpanEnd()
			labelHexLen := k.off - labelOff
			k.skipLine()

			parent := k.slots[parentId]
			node := &docNode{
				id:          id,
				labelOff:    labelOff,
				labelHexLen: labelHexLen,
				parent:      parent,
			}
			k.slots[id] = node
			insertAtPosition(parent, position, node)
			inserts++
			childInsertions++
			parentWrites++
			nodeCount++
		} else if tag == 'D' {
			id := k.readInt()
			k.skipLine()
			node := k.slots[id]
			spliceOut(node)
			node.parent = nil
			// Last strong reference dropped: *docNode is now garbage on Go's GC heap.
			k.slots[id] = nil
			deletes++
			childRemovals++
			parentWrites++
			nodeCount--
		} else if tag == 'R' {
			id := k.readInt()
			k.off++
			parentId := k.readInt()
			k.off++
			position := k.readInt()
			k.skipLine()
			node := k.slots[id]
			parent := k.slots[parentId]
			spliceOut(node)
			node.parent = parent
			insertAtPosition(parent, position, node)
			reparents++
			childInsertions++
			childRemovals++
			parentWrites++
		} else {
			k.skipLine()
		}
	}

	k.fnv = 0x811c9dc5
	k.dfsMix(k.slots[0])

	k.results[0] = uint32(inserts)
	k.results[1] = uint32(deletes)
	k.results[2] = uint32(reparents)
	k.results[3] = uint32(nodeCount)
	k.results[4] = uint32(childInsertions)
	k.results[5] = uint32(childRemovals)
	k.results[6] = uint32(parentWrites)
	k.results[7] = k.fnv
	return int32(nodeCount)
}

//go:wasmexport gc_document_edit_trace_staged
func gcDocumentEditTraceStaged() int32 {
	return globalKernel.runGcDocumentEditTrace()
}

//go:wasmexport gc_document_edit_trace_out
func gcDocumentEditTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func (k *gcDocumentKernel) gcDocumentEditTrace(
	fixtureJs js.Value,
	fixtureLen int,
	outJs js.Value,
) int {
	k.stageGcDocumentEditTrace(fixtureJs, fixtureLen)
	nodeCount := k.runGcDocumentEditTrace()
	copyU32ToJS(outJs, k.results[:])
	return int(nodeCount)
}

func main() {
	done := make(chan struct{})
	disposed := false

	stageFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		globalKernel.stageGcDocumentEditTrace(args[0], args[1].Int())
		return nil
	})
	legacyFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		return globalKernel.gcDocumentEditTrace(args[0], args[1].Int(), args[2])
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
	obj.Set("stage_gc_document_edit_trace", stageFn)
	obj.Set("gc_document_edit_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
