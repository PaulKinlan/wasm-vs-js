//go:build js && wasm

// dom-table-sort-filter-pagination Go / Wasm (Bundled GC) Track A kernel —
// exact mirror of table_sort_kernel.c & table_sort_kernel.dart.
//
// Generates the frozen 120-action trace from seed 0x31415926 over 5,000 rows,
// executes stable merge sorts (JS string-order ranks for name/category/status),
// category filters, pagination, and cell edits, writes [filteredCount,
// totalSorts, totalFilters, pageSliceCount, pageScoreSum] into `resultsJs`,
// and returns pageScoreSum (oracle: 1000, 44, 40, 50, 24888).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	tableRows    = 5000
	tablePage    = 50
	tableActions = 120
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

type tableSortKernels struct {
	scores   [tableRows]int32
	filt     [tableRows]int32
	mergeTmp [tableRows]int32
	sa       [8]byte
	sb       [8]byte
	results  [5]uint32
	seed     uint32
}

func (k *tableSortKernels) randNext() float64 {
	k.seed ^= k.seed << 13
	k.seed ^= uint32(int32(k.seed) >> 17)
	k.seed ^= k.seed << 5
	return float64(k.seed) / 4294967296.0
}

func catRank(c int32) int {
	if c == 0 {
		return 0 // alpha
	}
	if c == 1 {
		return 1 // beta
	}
	if c == 2 {
		return 4 // gamma
	}
	if c == 3 {
		return 2 // delta
	}
	return 3 // epsilon
}

func statRank(s int32) int {
	if s == 0 {
		return 0 // active
	}
	if s == 1 {
		return 2 // pending
	}
	return 1 // archived
}

func (k *tableSortKernels) cmpName(a, b int32) int {
	na := 0
	nb := 0
	x := a
	for {
		k.sa[na] = byte('0' + (x % 10))
		na++
		x /= 10
		if x == 0 {
			break
		}
	}
	x = b
	for {
		k.sb[nb] = byte('0' + (x % 10))
		nb++
		x /= 10
		if x == 0 {
			break
		}
	}
	i := 0
	for i < na && i < nb {
		ca := k.sa[na-1-i]
		cb := k.sb[nb-1-i]
		if ca != cb {
			if ca < cb {
				return -1
			}
			return 1
		}
		i++
	}
	if na != nb {
		if na < nb {
			return -1
		}
		return 1
	}
	return 0
}

func (k *tableSortKernels) cmpRow(aID, bID int32, col, asc int) int {
	cmp := 0
	if col == 0 {
		if aID < bID {
			cmp = -1
		} else if aID > bID {
			cmp = 1
		}
	} else if col == 1 {
		cmp = k.cmpName(aID, bID)
	} else if col == 2 {
		ra := catRank(aID % 5)
		rb := catRank(bID % 5)
		if ra < rb {
			cmp = -1
		} else if ra > rb {
			cmp = 1
		}
	} else if col == 3 {
		sa := k.scores[aID]
		sb := k.scores[bID]
		if sa < sb {
			cmp = -1
		} else if sa > sb {
			cmp = 1
		}
	} else if col == 4 {
		ra := statRank(aID % 3)
		rb := statRank(bID % 3)
		if ra < rb {
			cmp = -1
		} else if ra > rb {
			cmp = 1
		}
	}
	if asc != 0 {
		return cmp
	}
	return -cmp
}

func (k *tableSortKernels) stableMergeSort(n, col, asc int) {
	if n <= 1 {
		return
	}
	src := k.filt[:n]
	dst := k.mergeTmp[:n]
	swapped := false
	for width := 1; width < n; width <<= 1 {
		for left := 0; left < n; left += width << 1 {
			mid := left + width
			if mid > n {
				mid = n
			}
			right := left + (width << 1)
			if right > n {
				right = n
			}
			i, j, out := left, mid, left
			for i < mid && j < right {
				if k.cmpRow(src[j], src[i], col, asc) < 0 {
					dst[out] = src[j]
					j++
				} else {
					dst[out] = src[i]
					i++
				}
				out++
			}
			for i < mid {
				dst[out] = src[i]
				i++
				out++
			}
			for j < right {
				dst[out] = src[j]
				j++
				out++
			}
		}
		src, dst = dst, src
		swapped = !swapped
	}
	if swapped {
		copy(k.filt[:n], src)
	}
}

var globalKernel = &tableSortKernels{}

func (k *tableSortKernels) runTableSortTrace() uint32 {
	for i := int32(0); i < tableRows; i++ {
		k.scores[i] = (i * 37) % 1000
		k.filt[i] = i
	}
	filteredCount := tableRows
	currentPage := 0
	pageSize := tablePage
	var totalSorts uint32
	var totalFilters uint32

	k.seed = 0x31415926
	for a := 0; a < tableActions; a++ {
		opType := k.randNext()
		if opType < 0.35 {
			col := int(k.randNext() * 5.0)
			asc := 0
			if k.randNext() > 0.5 {
				asc = 1
			}
			k.stableMergeSort(filteredCount, col, asc)
			totalSorts++
		} else if opType < 0.70 {
			fIdx := int32(k.randNext() * 6.0)
			out := 0
			if fIdx == 5 {
				for i := int32(0); i < tableRows; i++ {
					k.filt[out] = i
					out++
				}
			} else {
				for i := int32(0); i < tableRows; i++ {
					if (i % 5) == fIdx {
						k.filt[out] = i
						out++
					}
				}
			}
			filteredCount = out
			totalFilters++
		} else if opType < 0.90 {
			currentPage = int(k.randNext() * 20.0)
			pageSize = tablePage
		} else {
			rowID := int(k.randNext() * 5000.0)
			newScore := int32(k.randNext() * 1000.0)
			if rowID >= 0 && rowID < tableRows {
				k.scores[rowID] = newScore
			}
		}
	}

	pageStart := currentPage * pageSize
	pageEnd := pageStart + pageSize
	if pageEnd > filteredCount {
		pageEnd = filteredCount
	}
	sliceLen := pageEnd - pageStart
	if sliceLen < 0 {
		sliceLen = 0
	}
	var pageScoreSum uint32
	for i := pageStart; i < pageEnd; i++ {
		pageScoreSum += uint32(k.scores[k.filt[i]])
	}

	k.results[0] = uint32(filteredCount)
	k.results[1] = totalSorts
	k.results[2] = totalFilters
	k.results[3] = uint32(sliceLen)
	k.results[4] = pageScoreSum
	return pageScoreSum
}

//go:wasmexport table_sort_trace_staged
func tableSortTraceStaged() uint32 {
	return globalKernel.runTableSortTrace()
}

//go:wasmexport table_sort_trace_out
func tableSortTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func stageTableSortTrace(_ js.Value, _ []js.Value) any {
	return nil
}

func (k *tableSortKernels) tableSortTrace(_ js.Value, args []js.Value) any {
	pageScoreSum := k.runTableSortTrace()
	copyU32ToJS(args[0], k.results[:])
	return pageScoreSum
}

func main() {
	done := make(chan struct{})
	var closeOnce sync.Once

	stageFn := js.FuncOf(stageTableSortTrace)
	legacyFn := js.FuncOf(globalKernel.tableSortTrace)
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_table_sort_trace", stageFn)
	obj.Set("table_sort_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
