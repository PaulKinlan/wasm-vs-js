//go:build js && wasm

// dom-virtualized-grid-v1 Go / Wasm (Track A) kernel — exact mirror of
// grid_trace_kernel.dart and grid_trace_kernel.c.
//
// Replays the frozen 1,604,864-byte fixture (100,000 rows x 16B + 300 actions
// x 16B) with stable bottom-up merge sort, group filtering, virtualized DOM
// slot reconciliation, and inline FNV-1a command-stream hashing. Writes all 18
// u32 counters + final checkpoint + digest into `resultsJs` and returns 0 on
// success (oracle commandDigest: 0x83889fa4).

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	gridRows         = 100000
	gridActions      = 300
	gridHeaderBytes  = 64
	gridRowBytes     = 16
	gridActionBytes  = 16
	gridFixtureBytes = gridHeaderBytes + gridRows*gridRowBytes + gridActions*gridActionBytes
	gridMagic        = 0x31445247
	gridEmpty        = 0xFFFFFFFF
	gridMaxMounted   = 28
)

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

type virtualizedGridKernel struct {
	fixture      []byte
	scores       []int32
	groups       []uint32
	orderRows    []uint32
	scratchRows  []uint32
	filteredRows []uint32

	slotRows      [gridMaxMounted]uint32
	slotScores    [gridMaxMounted]int32
	slotIndexes   [gridMaxMounted]uint32
	slotSelected  [gridMaxMounted]uint32
	slotPositions [gridMaxMounted]uint32
	visible       [gridMaxMounted]uint32
	used          [gridMaxMounted]uint8

	slotCount          uint32
	commandDigest      uint32
	commandCount       uint32
	rowsScanned        uint32
	comparisons        uint32
	events             uint32
	physicalCreates    uint32
	physicalReuses     uint32
	physicalUpdates    uint32
	physicalPlacements uint32
	physicalHides      uint32
	focusOperations    uint32
	layoutReads        uint32
	filteredLength     uint32
	finalStart         uint32
	finalEnd           uint32
	finalVisibleLength uint32
	focused            uint32
	selected           uint32
	filterGroup        uint32
	scrollOffset       uint32
	fixtureLen         int
	results            [18]uint32
}

var globalKernel *virtualizedGridKernel

func newVirtualizedGridKernel() *virtualizedGridKernel {
	return &virtualizedGridKernel{
		fixture:      make([]byte, gridFixtureBytes),
		scores:       make([]int32, gridRows),
		groups:       make([]uint32, gridRows),
		orderRows:    make([]uint32, gridRows),
		scratchRows:  make([]uint32, gridRows),
		filteredRows: make([]uint32, gridRows),
	}
}

func (k *virtualizedGridKernel) read32(at int) uint32 {
	b := k.fixture[at : at+4]
	return uint32(b[0]) | (uint32(b[1]) << 8) | (uint32(b[2]) << 16) | (uint32(b[3]) << 24)
}

func (k *virtualizedGridKernel) hashU32(v uint32) {
	d := k.commandDigest
	for i := 0; i < 4; i++ {
		d = (d ^ (v & 0xff)) * 0x01000193
		v >>= 8
	}
	k.commandDigest = d
}

func (k *virtualizedGridKernel) emit(op, a, b, c, d, e uint32) {
	k.hashU32(op)
	k.hashU32(a)
	k.hashU32(b)
	k.hashU32(c)
	k.hashU32(d)
	k.hashU32(e)
	k.commandCount++
}

func (k *virtualizedGridKernel) compareRows(a, b, direction uint32) int {
	sa := k.scores[a]
	sb := k.scores[b]
	if sa != sb {
		if direction != 0 {
			if sb < sa {
				return -1
			}
			return 1
		}
		if sa < sb {
			return -1
		}
		return 1
	}
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func (k *virtualizedGridKernel) rebuildFilter(fg uint32) {
	k.filteredLength = 0
	for i := 0; i < gridRows; i++ {
		row := k.orderRows[i]
		k.rowsScanned++
		if fg == gridEmpty || k.groups[row] == fg {
			k.filteredRows[k.filteredLength] = row
			k.filteredLength++
		}
	}
}

func (k *virtualizedGridKernel) stableSort(direction, fg uint32) {
	source := k.orderRows
	target := k.scratchRows
	for width := 1; width < gridRows; width *= 2 {
		for left := 0; left < gridRows; left += width * 2 {
			middle := left + width
			if middle > gridRows {
				middle = gridRows
			}
			right := left + width*2
			if right > gridRows {
				right = gridRows
			}
			i := left
			j := middle
			out := left
			for i < middle && j < right {
				k.comparisons++
				if k.compareRows(source[i], source[j], direction) <= 0 {
					target[out] = source[i]
					out++
					i++
				} else {
					target[out] = source[j]
					out++
					j++
				}
			}
			for i < middle {
				target[out] = source[i]
				out++
				i++
			}
			for j < right {
				target[out] = source[j]
				out++
				j++
			}
		}
		source, target = target, source
	}
	if &source[0] != &k.orderRows[0] {
		copy(k.orderRows, source)
	}
	k.rebuildFilter(fg)
}

func (k *virtualizedGridKernel) visibleIndex(row, length uint32) int {
	for i := uint32(0); i < length; i++ {
		if k.visible[i] == row {
			return int(i)
		}
	}
	return -1
}

func (k *virtualizedGridKernel) reconcile(actionIndex uint32) {
	const visibleRows uint32 = 20
	const overscan uint32 = 4

	quotient := k.scrollOffset / 24
	base := k.filteredLength
	if quotient < base {
		base = quotient
	}
	var start uint32
	if base > overscan {
		start = base - overscan
	}
	upper := base + visibleRows + overscan
	end := k.filteredLength
	if upper < end {
		end = upper
	}
	visibleLength := end - start

	for i := 0; i < gridMaxMounted; i++ {
		k.used[i] = 0
	}
	for i := uint32(0); i < visibleLength; i++ {
		k.visible[i] = k.filteredRows[start+i]
	}

	for position := uint32(0); position < visibleLength; position++ {
		row := k.visible[position]
		slot := -1
		for candidate := uint32(0); candidate < k.slotCount; candidate++ {
			if k.slotRows[candidate] == row {
				slot = int(candidate)
				break
			}
		}
		var isSelected uint32
		if row == k.selected {
			isSelected = 1
		}
		if slot < 0 {
			for candidate := uint32(0); candidate < k.slotCount; candidate++ {
				if k.visibleIndex(k.slotRows[candidate], visibleLength) < 0 && k.used[candidate] == 0 {
					slot = int(candidate)
					break
				}
			}
			if slot < 0 {
				if k.slotCount >= gridMaxMounted {
					return
				}
				slot = int(k.slotCount)
				k.slotCount++
				k.emit(1, uint32(slot), row, start+position, uint32(k.scores[row]), isSelected)
				k.physicalCreates++
			} else {
				k.emit(2, uint32(slot), row, start+position, uint32(k.scores[row]), isSelected)
				k.physicalReuses++
			}
			k.slotRows[slot] = row
			k.slotScores[slot] = k.scores[row]
			k.slotIndexes[slot] = start + position
			k.slotSelected[slot] = isSelected
		} else if k.slotScores[slot] != k.scores[row] ||
			k.slotIndexes[slot] != start+position ||
			k.slotSelected[slot] != isSelected {
			k.emit(3, uint32(slot), row, start+position, uint32(k.scores[row]), isSelected)
			k.physicalUpdates++
			k.slotScores[slot] = k.scores[row]
			k.slotIndexes[slot] = start + position
			k.slotSelected[slot] = isSelected
		}
		k.used[slot] = 1
		if k.slotPositions[slot] != position {
			k.emit(4, uint32(slot), position, row, start+position, 0)
			k.physicalPlacements++
			k.slotPositions[slot] = position
		}
	}

	for slot := uint32(0); slot < k.slotCount; slot++ {
		if k.used[slot] == 0 && k.slotRows[slot] != gridEmpty {
			k.emit(5, slot, k.slotRows[slot], 0, 0, 0)
			k.physicalHides++
			k.slotRows[slot] = gridEmpty
			k.slotPositions[slot] = gridEmpty
		}
	}

	for slot := uint32(0); slot < k.slotCount; slot++ {
		if k.slotRows[slot] == k.focused {
			k.emit(6, slot, k.focused, 0, 0, 0)
			k.focusOperations++
			break
		}
	}

	k.emit(7, actionIndex, visibleLength, start, end, k.filteredLength)
	k.layoutReads++
	k.finalStart = start
	k.finalEnd = end
	k.finalVisibleLength = visibleLength
}

func (k *virtualizedGridKernel) stageGridTrace(this js.Value, args []js.Value) any {
	fixtureJs := args[0]
	k.fixtureLen = args[2].Int()
	if k.fixtureLen == gridFixtureBytes {
		js.CopyBytesToGo(k.fixture, fixtureJs)
	}
	return nil
}

func (k *virtualizedGridKernel) runGridTrace() int32 {
	if k.fixtureLen != gridFixtureBytes {
		return 1
	}

	if k.read32(0) != gridMagic ||
		k.read32(4) != 1 ||
		k.read32(8) != gridRows ||
		k.read32(12) != gridActions {
		return 2
	}

	k.commandDigest = 0x811c9dc5
	k.commandCount = 0
	k.rowsScanned = 0
	k.comparisons = 0
	k.events = 0
	k.physicalCreates = 0
	k.physicalReuses = 0
	k.physicalUpdates = 0
	k.physicalPlacements = 0
	k.physicalHides = 0
	k.focusOperations = 0
	k.layoutReads = 0
	k.filteredLength = gridRows
	k.focused = gridEmpty
	k.selected = gridEmpty
	k.filterGroup = gridEmpty
	k.scrollOffset = 0
	k.slotCount = 0
	for i := 0; i < gridMaxMounted; i++ {
		k.slotRows[i] = gridEmpty
		k.slotIndexes[i] = gridEmpty
		k.slotPositions[i] = gridEmpty
		k.slotSelected[i] = 0
		k.slotScores[i] = 0
	}

	rowOffset := gridHeaderBytes
	for i := uint32(0); i < gridRows; i++ {
		id := k.read32(rowOffset)
		if id != i {
			return 3
		}
		k.scores[id] = int32(k.read32(rowOffset + 4))
		k.groups[id] = k.read32(rowOffset + 8)
		k.orderRows[i] = id
		k.filteredRows[i] = id
		rowOffset += gridRowBytes
	}

	const actionOffset = gridHeaderBytes + gridRows*gridRowBytes
	for action := uint32(0); action < gridActions; action++ {
		at := actionOffset + int(action)*gridActionBytes
		if k.read32(at) != action*100 {
			return 4
		}
		typ := k.read32(at + 4)
		a := k.read32(at + 8)
		b := k.read32(at + 12)
		switch typ {
		case 0:
			var maxOffset uint32
			if k.filteredLength > 20 {
				maxOffset = (k.filteredLength - 20) * 24
			}
			if a < maxOffset {
				k.scrollOffset = a
			} else {
				k.scrollOffset = maxOffset
			}
		case 1:
			k.filterGroup = a
			k.rebuildFilter(k.filterGroup)
			k.scrollOffset = 0
		case 2:
			k.stableSort(a&1, k.filterGroup)
		case 3:
			if a >= gridRows {
				return 5
			}
			k.scores[a] = int32(b)
			k.selected = a
		case 4:
			if a == gridEmpty {
				quot := k.scrollOffset / 24
				basePos := quot + 5
				if basePos >= k.filteredLength {
					basePos = k.filteredLength - 1
				}
				k.focused = k.filteredRows[basePos]
			} else {
				if a >= gridRows {
					return 6
				}
				k.focused = a
			}
			k.selected = k.focused
		default:
			return 7
		}
		k.events++
		k.reconcile(action)
	}

	k.results[0] = k.commandDigest
	k.results[1] = k.rowsScanned
	k.results[2] = k.comparisons
	k.results[3] = k.events
	k.results[4] = k.commandCount
	k.results[5] = k.physicalCreates
	k.results[6] = k.physicalReuses
	k.results[7] = k.physicalUpdates
	k.results[8] = k.physicalPlacements
	k.results[9] = k.physicalHides
	k.results[10] = k.focusOperations
	k.results[11] = k.layoutReads
	k.results[12] = k.finalStart
	k.results[13] = k.finalEnd
	k.results[14] = k.finalVisibleLength
	k.results[15] = k.focused
	k.results[16] = k.selected
	k.results[17] = k.filteredLength
	return 0
}

//go:wasmexport grid_trace_staged
func gridTraceStaged() int32 {
	return globalKernel.runGridTrace()
}

//go:wasmexport grid_trace_out
func gridTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func (k *virtualizedGridKernel) gridTrace(this js.Value, args []js.Value) any {
	k.stageGridTrace(this, args)
	status := k.runGridTrace()
	if status != 0 {
		return int(status)
	}
	resBytes := unsafe.Slice((*byte)(unsafe.Pointer(&k.results[0])), len(k.results)*4)
	js.CopyBytesToJS(asUint8Array(args[1]), resBytes)
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	globalKernel = newVirtualizedGridKernel()
	stageFn := js.FuncOf(globalKernel.stageGridTrace)
	legacyFn := js.FuncOf(globalKernel.gridTrace)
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
	obj.Set("stage_grid_trace", stageFn)
	obj.Set("grid_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
