//go:build js && wasm

// archive-zip-workspace-v1 Go (GOOS=js GOARCH=wasm) Track A kernel — exact
// mirror of zip_kernel.c / zip_kernel.dart.
//
// Builds a 1,000-entry fixed-Huffman DEFLATE ZIP archive in memory, parses the
// EOCD and central directory, generates the listing buffer, inflates the 4
// selected entries (< 1,000), and computes FNV-1a digests over the archive and
// extracted buffers. All 17 u32 counters/digests are written to a Go slice
// allocated before timing (stage_zip_build), as the linear-memory variants
// write them into their memory; the harness times zip_build_staged and reads
// the counters back with read_zip_build_out.
package main

import (
	"encoding/binary"
	"syscall/js"
	"unsafe"
)

const (
	boundedEntryCount = 1000
	utf8Flag          = 0x0800
	unixMode          = 0x81a4 // octal 0100644
	archiveCap        = 1048576
	extractCap        = 1048576
	listingCap        = 1048576
)

var selectedEntries = [10]int{
	0, 1, 17, 997, 2048, 4096, 7001, 8191, 9998, 9999,
}

var lengthBase = [29]int{
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
	35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
}

var lengthExtra = [29]uint{
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
	3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
}

var distBase = [30]int{
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
	257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
}

var distExtra = [30]uint{
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
	7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
}

var (
	pathBases  = [4][]byte{[]byte("src"), []byte("data"), []byte("assets"), []byte("docs")}
	pathStems  = [4][]byte{[]byte("module"), []byte("event"), []byte("blob"), []byte("note")}
	pathExts   = [4][]byte{[]byte("ts"), []byte("json"), []byte("bin"), []byte("md")}
	cafePrefix = []byte("/caf")
	templates  = [4][]byte{
		[]byte("export const value = "),
		[]byte(`{"event":"workspace","value":`),
		nil,
		[]byte("# Workspace note "),
	}
)

var uint8ArrayCtor js.Value

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func u32AsBytes(s []uint32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
}

type zipEntryMeta struct {
	localOffset    uint32
	crc            uint32
	compressedSize uint32
	plainSize      uint32
	nameSize       uint16
}

type deflateCounters struct {
	literals     uint32
	matches      uint32
	matchedBytes uint32
}

type bitWriter struct {
	buf  []byte
	at   int
	acc  uint32
	bits uint
	ok   bool
}

func (w *bitWriter) putBits(value uint32, width uint) {
	w.acc |= value << w.bits
	w.bits += width
	for w.bits >= 8 {
		if w.at >= len(w.buf) {
			w.ok = false
			return
		}
		w.buf[w.at] = byte(w.acc & 0xff)
		w.at++
		w.acc >>= 8
		w.bits -= 8
	}
}

type bitReader struct {
	buf  []byte
	at   int
	acc  uint32
	bits uint
	ok   bool
}

func (r *bitReader) getBits(width uint) uint32 {
	for r.bits < width {
		if r.at >= len(r.buf) {
			r.ok = false
			return 0
		}
		r.acc |= uint32(r.buf[r.at]) << r.bits
		r.at++
		r.bits += 8
	}
	mask := uint32((1 << width) - 1)
	v := r.acc & mask
	r.acc >>= width
	r.bits -= width
	return v
}

func reverseBits(value uint32, width uint) uint32 {
	var r uint32
	for i := uint(0); i < width; i++ {
		r = (r << 1) | ((value >> i) & 1)
	}
	return r
}

func fixedCode(symbol int) (uint32, uint) {
	if symbol <= 143 {
		return reverseBits(uint32(0x30+symbol), 8), 8
	}
	if symbol <= 255 {
		return reverseBits(uint32(0x190+symbol-144), 9), 9
	}
	if symbol <= 279 {
		return reverseBits(uint32(symbol-256), 7), 7
	}
	return reverseBits(uint32(0xc0+symbol-280), 8), 8
}

func deflateFixed(input []byte, out []byte, stats *deflateCounters) int {
	w := bitWriter{buf: out, ok: true}
	w.putBits(1, 1)
	w.putBits(1, 2)
	n := len(input)
	pos := 0
	for pos < n && w.ok {
		best := 0
		bestDist := 0
		earliest := 0
		if pos > 1024 {
			earliest = pos - 1024
		}
		for candidate := pos; candidate > earliest; {
			candidate--
			length := 0
			for length < 258 && pos+length < n && input[candidate+length] == input[pos+length] {
				length++
			}
			if length >= 3 && length > best {
				best = length
				bestDist = pos - candidate
			}
		}
		if best >= 3 {
			li := 28
			for k := 0; k < 29; k++ {
				maxLen := lengthBase[k] + ((1 << lengthExtra[k]) - 1)
				if best <= maxLen {
					li = k
					break
				}
			}
			code, width := fixedCode(257 + li)
			w.putBits(code, width)
			if lengthExtra[li] != 0 {
				w.putBits(uint32(best-lengthBase[li]), lengthExtra[li])
			}
			di := 0
			for di+1 < 30 && bestDist >= distBase[di+1] {
				di++
			}
			w.putBits(reverseBits(uint32(di), 5), 5)
			if distExtra[di] != 0 {
				w.putBits(uint32(bestDist-distBase[di]), distExtra[di])
			}
			stats.matches++
			stats.matchedBytes += uint32(best)
			pos += best
		} else {
			code, width := fixedCode(int(input[pos]))
			pos++
			w.putBits(code, width)
			stats.literals++
		}
	}
	code, width := fixedCode(256)
	w.putBits(code, width)
	if w.bits != 0 && w.ok {
		if w.at >= len(w.buf) {
			w.ok = false
		} else {
			w.buf[w.at] = byte(w.acc & 0xff)
			w.at++
		}
	}
	if !w.ok {
		return 0
	}
	return w.at
}

func (r *bitReader) decodeSymbol() int {
	var code uint32
	for width := uint(1); width <= 9; width++ {
		code |= r.getBits(1) << (width - 1)
		if !r.ok {
			return -1
		}
		for s := 0; s <= 287; s++ {
			fc, fw := fixedCode(s)
			if fw == width && fc == code {
				return s
			}
		}
	}
	return -1
}

func inflateFixed(input []byte, out []byte, expected int) bool {
	r := bitReader{buf: input, ok: true}
	if r.getBits(1) != 1 || r.getBits(2) != 1 {
		return false
	}
	at := 0
	for {
		s := r.decodeSymbol()
		if s == 256 {
			break
		}
		if s < 0 {
			return false
		}
		if s < 256 {
			if at >= expected {
				return false
			}
			out[at] = byte(s)
			at++
			continue
		}
		if s > 285 {
			return false
		}
		li := s - 257
		length := lengthBase[li] + int(r.getBits(lengthExtra[li]))
		dc := int(reverseBits(r.getBits(5), 5))
		if dc >= 30 {
			return false
		}
		dist := distBase[dc] + int(r.getBits(distExtra[dc]))
		if dist > at || at+length > expected {
			return false
		}
		for i := 0; i < length; i++ {
			out[at] = out[at-dist]
			at++
		}
	}
	return r.ok && at == expected
}

func crc32Bytes(input []byte) uint32 {
	crc := uint32(0xffffffff)
	for _, b := range input {
		crc ^= uint32(b)
		for bit := 0; bit < 8; bit++ {
			if crc&1 != 0 {
				crc = 0xedb88320 ^ (crc >> 1)
			} else {
				crc >>= 1
			}
		}
	}
	return crc ^ 0xffffffff
}

func pathFor(index int, out []byte) int {
	at := 0
	family := index & 3
	at += copy(out[at:], pathBases[family])
	if index%997 == 0 {
		at += copy(out[at:], cafePrefix)
		out[at] = 0xc3
		out[at+1] = 0xa9
		at += 2
	} else if index%991 == 0 {
		out[at] = 0x2f
		out[at+1] = 0xe6
		out[at+2] = 0x9d
		out[at+3] = 0xb1
		out[at+4] = 0xe4
		out[at+5] = 0xba
		out[at+6] = 0xac
		at += 7
	}
	out[at] = '/'
	at++
	group := index / 100
	out[at] = byte('0' + ((group / 100) % 10))
	out[at+1] = byte('0' + ((group / 10) % 10))
	out[at+2] = byte('0' + (group % 10))
	out[at+3] = '/'
	at += 4
	at += copy(out[at:], pathStems[family])
	out[at] = '-'
	out[at+1] = byte('0' + ((index / 10000) % 10))
	out[at+2] = byte('0' + ((index / 1000) % 10))
	out[at+3] = byte('0' + ((index / 100) % 10))
	out[at+4] = byte('0' + ((index / 10) % 10))
	out[at+5] = byte('0' + (index % 10))
	out[at+6] = '.'
	at += 7
	at += copy(out[at:], pathExts[family])
	return at
}

func contentFor(index int, out []byte) int {
	n := 48 + (index % 113)
	state := uint32(0x9e3779b9) ^ uint32(index)
	f := index & 3
	tpl := templates[f]
	tl := len(tpl)
	for i := 0; i < n; i++ {
		state ^= state << 13
		state ^= state >> 17
		state ^= state << 5
		if f == 2 {
			out[i] = byte((state >> 24) ^ uint32(index&255))
		} else {
			out[i] = tpl[i%tl]
		}
	}
	return n
}

func selectedSlot(index int) int {
	for i := 0; i < len(selectedEntries); i++ {
		if selectedEntries[i] == index {
			return i
		}
	}
	return -1
}

func selectedCount(entryCount int) uint32 {
	var count uint32
	for i := 0; i < len(selectedEntries); i++ {
		if selectedEntries[i] < entryCount {
			count++
		}
	}
	return count
}

func fnv1a32(bytes []byte) uint32 {
	hash := uint32(2166136261)
	for _, b := range bytes {
		hash = (hash ^ uint32(b)) * 16777619
	}
	return hash
}

func appendU16LE(dst []byte, v uint16) []byte {
	return append(dst, byte(v), byte(v>>8))
}

func appendU32LE(dst []byte, v uint32) []byte {
	return append(dst, byte(v), byte(v>>8), byte(v>>16), byte(v>>24))
}

// The counters of the last run.
var zipCounters []uint32

// stageZipBuild allocates the counters the kernel writes. The harness calls
// it once, before timing, the way a linear-memory module has its counters
// laid out in memory. The kernel has no input array; of the results argument
// only the length is used.
func stageZipBuild(resultsJs js.Value) {
	zipCounters = make([]uint32, resultsJs.Length())
}

// zipBuildStaged is the timed entry point: the kernel on the staged counters.
// It is a Wasm export, which the page calls directly, like a C export. A
// function published through js.FuncOf is dispatched through wasm_exec.js and
// the Go scheduler on every call; only the entry points that run once go
// that way. The kernel has no input, so nothing is restored.
//
//go:wasmexport zip_build_staged
func zipBuildStaged() int32 {
	return int32(zipBuild(zipCounters))
}

// readZipBuildOut copies the counters of the last run to the caller, for the
// output check.
func readZipBuildOut(resultsJs js.Value) {
	js.CopyBytesToJS(asUint8Array(resultsJs), u32AsBytes(zipCounters))
}

// zipBuild is the kernel, a mirror of zip_kernel.c's zip_build.
func zipBuild(counters []uint32) int {
	for i := 0; i < 17; i++ {
		counters[i] = 0
	}

	archive := make([]byte, 0, 262144)
	extracted := make([]byte, 0, 1024)
	listing := make([]byte, 0, 65536)
	entries := make([]zipEntryMeta, boundedEntryCount)

	var nameBuf [64]byte
	var plainBuf [192]byte
	var compBuf [256]byte
	var expectedName [64]byte

	var inputTotal uint32
	var stats deflateCounters

	for i := 0; i < boundedEntryCount; i++ {
		nl := pathFor(i, nameBuf[:])
		pl := contentFor(i, plainBuf[:])
		cl := deflateFixed(plainBuf[:pl], compBuf[:], &stats)
		crc := crc32Bytes(plainBuf[:pl])
		if cl == 0 {
			return 1
		}
		entries[i] = zipEntryMeta{
			localOffset:    uint32(len(archive)),
			crc:            crc,
			compressedSize: uint32(cl),
			plainSize:      uint32(pl),
			nameSize:       uint16(nl),
		}

		if len(archive)+30+nl+cl > archiveCap {
			return 2
		}
		archive = appendU32LE(archive, 0x04034b50)
		archive = appendU16LE(archive, 20)
		archive = appendU16LE(archive, utf8Flag)
		archive = appendU16LE(archive, 8)
		archive = appendU16LE(archive, 0)
		archive = appendU16LE(archive, 0x21)
		archive = appendU32LE(archive, crc)
		archive = appendU32LE(archive, uint32(cl))
		archive = appendU32LE(archive, uint32(pl))
		archive = appendU16LE(archive, uint16(nl))
		archive = appendU16LE(archive, 0)
		archive = append(archive, nameBuf[:nl]...)
		archive = append(archive, compBuf[:cl]...)
		inputTotal += uint32(pl)
	}

	central := uint32(len(archive))
	for i := 0; i < boundedEntryCount; i++ {
		nl := pathFor(i, nameBuf[:])
		if len(archive)+46+nl > archiveCap {
			return 3
		}
		meta := entries[i]
		archive = appendU32LE(archive, 0x02014b50)
		archive = appendU16LE(archive, 0x0314)
		archive = appendU16LE(archive, 20)
		archive = appendU16LE(archive, utf8Flag)
		archive = appendU16LE(archive, 8)
		archive = appendU16LE(archive, 0)
		archive = appendU16LE(archive, 0x21)
		archive = appendU32LE(archive, meta.crc)
		archive = appendU32LE(archive, meta.compressedSize)
		archive = appendU32LE(archive, meta.plainSize)
		archive = appendU16LE(archive, uint16(nl))
		archive = appendU16LE(archive, 0)
		archive = appendU16LE(archive, 0)
		archive = appendU16LE(archive, 0)
		archive = appendU16LE(archive, 0)
		archive = appendU32LE(archive, uint32(unixMode)<<16)
		archive = appendU32LE(archive, meta.localOffset)
		archive = append(archive, nameBuf[:nl]...)
	}

	centralSize := uint32(len(archive)) - central
	if len(archive)+22 > archiveCap {
		return 4
	}
	archive = appendU32LE(archive, 0x06054b50)
	archive = appendU16LE(archive, 0)
	archive = appendU16LE(archive, 0)
	archive = appendU16LE(archive, boundedEntryCount)
	archive = appendU16LE(archive, boundedEntryCount)
	archive = appendU32LE(archive, centralSize)
	archive = appendU32LE(archive, central)
	archive = appendU16LE(archive, 0)

	counters[0] = boundedEntryCount
	counters[1] = inputTotal
	counters[2] = inputTotal
	counters[3] = stats.literals
	counters[4] = stats.matches
	counters[5] = stats.matchedBytes
	counters[6] = boundedEntryCount
	counters[7] = boundedEntryCount
	counters[8] = boundedEntryCount
	counters[9] = 0

	// inspect_zip pass
	e := len(archive) - 22
	count := int(binary.LittleEndian.Uint16(archive[e+8 : e+10]))
	cur := int(binary.LittleEndian.Uint32(archive[e+16 : e+20]))
	var exbytes uint32

	for i := 0; i < count; i++ {
		crc := binary.LittleEndian.Uint32(archive[cur+16 : cur+20])
		cs := int(binary.LittleEndian.Uint32(archive[cur+20 : cur+24]))
		ps := int(binary.LittleEndian.Uint32(archive[cur+24 : cur+28]))
		nl := int(binary.LittleEndian.Uint16(archive[cur+28 : cur+30]))
		lo := int(binary.LittleEndian.Uint32(archive[cur+42 : cur+46]))
		pathFor(i, expectedName[:])

		if len(listing)+14+nl > listingCap {
			return 5
		}
		listing = appendU16LE(listing, uint16(nl))
		listing = append(listing, archive[cur+46:cur+46+nl]...)
		listing = appendU32LE(listing, uint32(ps))
		listing = appendU32LE(listing, uint32(cs))
		listing = appendU32LE(listing, crc)

		dataOff := lo + 30 + nl
		if selectedSlot(i) >= 0 {
			if !inflateFixed(archive[dataOff:dataOff+cs], plainBuf[:], ps) {
				return 6
			}
			if len(extracted)+8+ps > extractCap {
				return 7
			}
			extracted = appendU32LE(extracted, uint32(i))
			extracted = appendU32LE(extracted, uint32(ps))
			extracted = append(extracted, plainBuf[:ps]...)
			exbytes += uint32(ps)
		}
		cur += 46 + nl
	}

	counters[10] = uint32(count)
	counters[11] = selectedCount(count)
	counters[12] = exbytes
	counters[13] = 0
	counters[14] = 0
	counters[15] = fnv1a32(archive)
	counters[16] = fnv1a32(extracted)
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	// zip_build stages, runs and reads back in one call, for callers that
	// pass their array along. Nothing times it.
	zipBuildFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageZipBuild(args[0])
		status := zipBuildStaged()
		readZipBuildOut(args[0])
		return status
	})
	stageZipBuildFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageZipBuild(args[0])
		return nil
	})
	readZipBuildOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readZipBuildOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !closed {
			closed = true
			close(done)
		}
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("zip_build", zipBuildFn)
	obj.Set("stage_zip_build", stageZipBuildFn)
	obj.Set("read_zip_build_out", readZipBuildOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	zipBuildFn.Release()
	stageZipBuildFn.Release()
	readZipBuildOutFn.Release()
	disposeFn.Release()
}
