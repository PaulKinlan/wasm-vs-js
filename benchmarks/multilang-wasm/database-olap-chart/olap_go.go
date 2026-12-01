//go:build js && wasm

// database-olap-chart Go / Wasm (Bundled GC) Track A kernel — exact mirror of
// benchmarks/multilang-wasm/database-olap-chart/olap.c & olap.dart: u32/u64
// OLAP aggregation over 10,000 rows × 5 queries with bottom-up stable merge sort.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	rows            = 10000
	queries         = 5
	categories      = 16
	top             = 8
	rowWords        = 6
	queryWords      = 6
	header          = 8
	outPerQuery     = 112
	outputWords     = queries * outPerQuery
	inputWordsCount = header + rows*rowWords + queries*queryWords
	expectedBytes   = inputWordsCount * 4
	magic           = 0x50414c4f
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

func copyU32ToGo(dst []uint32, src js.Value) {
	if len(dst) == 0 {
		return
	}
	u8 := asUint8Array(src)
	if u8.Get("byteLength").Int() == 0 {
		return
	}
	dstBytes := unsafe.Slice((*byte)(unsafe.Pointer(&dst[0])), len(dst)*4)
	js.CopyBytesToGo(dstBytes, u8)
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

type olapKernels struct {
	input     [inputWordsCount]uint32
	result    [outputWords]uint32
	indexes   [rows]uint32
	temporary [rows]uint32
	counters  [9]uint32
}

func (k *olapKernels) columnValue(column, row uint32) uint32 {
	return k.input[header+column*rows+row]
}

func (k *olapKernels) rowKey(row, column uint32) uint32 {
	if column == 0 {
		return k.columnValue(5, row)
	}
	return k.columnValue(4, row)
}

func (k *olapKernels) before(left, right, column uint32, descending bool) bool {
	a := k.rowKey(left, column)
	b := k.rowKey(right, column)
	if a != b {
		if descending {
			return a > b
		}
		return a < b
	}
	return left < right
}

func (k *olapKernels) stableSort(length, column uint32, descending bool) {
	for width := uint32(1); width < length; width *= 2 {
		for left := uint32(0); left < length; left += width * 2 {
			mid := left + width
			if mid > length {
				mid = length
			}
			right := left + width*2
			if right > length {
				right = length
			}
			i, j, out := left, mid, left
			for i < mid && j < right {
				k.counters[4]++
				if k.before(k.indexes[i], k.indexes[j], column, descending) {
					k.temporary[out] = k.indexes[i]
					i++
				} else {
					k.temporary[out] = k.indexes[j]
					j++
				}
				out++
			}
			for i < mid {
				k.temporary[out] = k.indexes[i]
				i++
				out++
			}
			for j < right {
				k.temporary[out] = k.indexes[j]
				j++
				out++
			}
			for idx := left; idx < right; idx++ {
				k.indexes[idx] = k.temporary[idx]
			}
		}
	}
}

func (k *olapKernels) run(_ js.Value, args []js.Value) any {
	byteLength := args[2].Int()
	if byteLength != expectedBytes {
		return 0
	}
	copyU32ToGo(k.input[:], args[0])
	if k.input[0] != magic ||
		k.input[1] != 1 ||
		k.input[2] != rows ||
		k.input[3] != queries ||
		k.input[4] != categories ||
		k.input[5] != top ||
		k.input[6] != rowWords ||
		k.input[7] != queryWords {
		return 0
	}
	k.counters = [9]uint32{}
	k.counters[0] = queries
	k.counters[6] = queries * categories
	k.counters[7] = queries * top
	k.counters[8] = outputWords

	const queryStart = header + rows*rowWords
	for q := uint32(0); q < queries; q++ {
		qp := queryStart + q*queryWords
		regionMask := k.input[qp]
		categoryMask := k.input[qp+1]
		minUnits := k.input[qp+2]
		descending := k.input[qp+3] != 0
		sortColumn := k.input[qp+4]
		revision := k.input[qp+5]

		var count [categories]uint32
		var units [categories]uint64
		var revenue [categories]uint64
		var matched uint32
		var filterDigest uint32 = 0x811c9dc5

		for row := uint32(0); row < rows; row++ {
			region := k.columnValue(1, row)
			category := k.columnValue(2, row)
			amount := k.columnValue(4, row)
			k.counters[1]++
			k.counters[2] += 3
			if ((regionMask>>region)&1) == 0 ||
				((categoryMask>>category)&1) == 0 ||
				amount < minUnits {
				continue
			}
			k.indexes[matched] = row
			matched++
			k.counters[3]++
			k.counters[5]++
			filterDigest = (filterDigest ^ row) * 0x01000193
			count[category]++
			units[category] += uint64(amount)
			revenue[category] += uint64(k.columnValue(5, row))
		}

		k.stableSort(matched, sortColumn, descending)

		out := q * outPerQuery
		k.result[out] = q
		out++
		k.result[out] = matched
		out++
		k.result[out] = sortColumn
		out++
		if descending {
			k.result[out] = 1
		} else {
			k.result[out] = 0
		}
		out++
		k.result[out] = filterDigest
		out++
		k.result[out] = top
		out++
		k.result[out] = categories
		out++
		k.result[out] = revision
		out++

		for i := uint32(0); i < top; i++ {
			row := k.indexes[i]
			k.result[out] = row
			out++
			k.result[out] = k.columnValue(4, row)
			out++
			k.result[out] = k.columnValue(5, row)
			out++
		}
		for b := uint32(0); b < categories; b++ {
			k.result[out] = count[b]
			out++
			k.result[out] = uint32(units[b])
			out++
			k.result[out] = uint32(units[b] >> 32)
			out++
			k.result[out] = uint32(revenue[b])
			out++
			k.result[out] = uint32(revenue[b] >> 32)
			out++
		}
	}

	copyU32ToJS(args[1], k.result[:])
	return int(outputWords)
}

func (k *olapKernels) counter(_ js.Value, args []js.Value) any {
	idx := args[0].Int()
	if idx >= 0 && idx < 9 {
		return k.counters[idx]
	}
	return uint32(0)
}

func main() {
	k := &olapKernels{}
	done := make(chan struct{})
	var closeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("run", js.FuncOf(k.run))
	obj.Set("counter", js.FuncOf(k.counter))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
