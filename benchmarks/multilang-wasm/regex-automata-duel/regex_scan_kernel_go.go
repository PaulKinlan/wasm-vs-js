// regex-automata-duel-demo Go/Wasm kernel (Track A) — exact mirror of
// regex_scan_kernel.dart and regex_scan_kernel.c.
//
// Walks the 20 precompiled DFA tables embedded in the frozen 1,163,248-byte
// RXA1 fixture over the 1,048,576-byte BMP-only ASCII corpus, hashes every
// emitted (patternId, startCP, endCP) tuple into an FNV-1a stream, and writes
// the nine u32 result words into a caller-owned Uint32Array.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const fixtureMagic uint32 = 0x31415852

var (
	uint8ArrayCtor js.Value
	fixtureBuf     []byte
)

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func readU32LE(b []byte, off int) uint32 {
	return uint32(b[off]) |
		(uint32(b[off+1]) << 8) |
		(uint32(b[off+2]) << 16) |
		(uint32(b[off+3]) << 24)
}

func fnvMixU32(h uint32, v uint32) uint32 {
	h = (h ^ (v & 0xff)) * 0x01000193
	h = (h ^ ((v >> 8) & 0xff)) * 0x01000193
	h = (h ^ ((v >> 16) & 0xff)) * 0x01000193
	h = (h ^ ((v >> 24) & 0xff)) * 0x01000193
	return h
}

func isValidEnd(b []byte, corpusOff, corpusLen, end int) bool {
	if end == corpusLen {
		return true
	}
	if end == corpusLen-1 {
		c := b[corpusOff+end]
		if c == 10 || c == 13 {
			return true
		}
	}
	if corpusLen >= 2 && end == corpusLen-2 {
		if b[corpusOff+end] == 13 && b[corpusOff+end+1] == 10 {
			return true
		}
	}
	return false
}

func regexScan(_ js.Value, args []js.Value) any {
	fixtureJs := args[0]
	resultsJs := args[1]
	fixtureLen := args[2].Int()

	if fixtureLen < 12 {
		return -1
	}
	if cap(fixtureBuf) < fixtureLen {
		fixtureBuf = make([]byte, fixtureLen)
	}
	b := fixtureBuf[:fixtureLen]
	js.CopyBytesToGo(b, fixtureJs)

	off := 0
	if readU32LE(b, off) != fixtureMagic {
		return -2
	}
	off += 4
	corpusLen := int(readU32LE(b, off))
	off += 4
	if corpusLen > fixtureLen-off {
		return -3
	}
	corpusOff := off
	off += corpusLen
	off = (off + 7) &^ 7
	patternCount := int(readU32LE(b, off))
	off += 4

	var matchesFound uint32
	var capturesExtracted uint32
	var boundaryCrossings uint32
	fnv := uint32(0x811c9dc5)

	for p := 0; p < patternCount; p++ {
		if off+12 > fixtureLen {
			return -4
		}
		stateCount := int(readU32LE(b, off))
		off += 4
		anchorStart := b[off] != 0
		anchorEnd := b[off+1] != 0
		captureGroups := uint32(b[off+2])
		off += 4
		patternId := readU32LE(b, off)
		off += 4
		off = (off + 1) &^ 1
		tableOff := off
		tableBytes := stateCount * 128 * 2
		if tableBytes > fixtureLen-off {
			return -5
		}
		off += tableBytes
		acceptOff := off
		if stateCount > fixtureLen-off {
			return -6
		}
		off += stateCount
		commitOff := off
		commitBytes := stateCount * 128
		if commitBytes > fixtureLen-off {
			return -7
		}
		off += commitBytes
		off = (off + 7) &^ 7

		boundaryCrossings++
		var patternMatches uint32
		search := 0
		for search <= corpusLen {
			if anchorStart && search > 0 {
				break
			}
			cursor := search
			state := 0
			best := -1
			if b[acceptOff+state] != 0 {
				if !anchorEnd || isValidEnd(b, corpusOff, corpusLen, cursor) {
					best = cursor
				}
			}
			for cursor < corpusLen {
				code := int(b[corpusOff+cursor])
				if code >= 128 {
					break
				}
				cell := (state << 7) + code
				if best == cursor && b[commitOff+cell] != 0 {
					break
				}
				tPos := tableOff + (cell << 1)
				raw := uint16(b[tPos]) | (uint16(b[tPos+1]) << 8)
				if raw >= 32768 {
					break
				}
				state = int(raw)
				cursor++
				if b[acceptOff+state] != 0 {
					if !anchorEnd || isValidEnd(b, corpusOff, corpusLen, cursor) {
						best = cursor
					}
				}
			}
			if best >= search {
				fnv = fnvMixU32(fnv, patternId)
				fnv = fnvMixU32(fnv, uint32(search))
				fnv = fnvMixU32(fnv, uint32(best))
				matchesFound++
				patternMatches++
				if best > search {
					search = best
				} else {
					search++
				}
			} else {
				if anchorStart {
					break
				}
				search++
			}
		}
		capturesExtracted += patternMatches * captureGroups
	}

	var results [9]uint32
	results[0] = matchesFound
	results[1] = uint32(patternCount)
	results[2] = uint32(corpusLen) * uint32(patternCount)
	results[3] = capturesExtracted
	results[4] = boundaryCrossings
	results[5] = uint32(fixtureLen)
	results[6] = uint32(corpusLen)
	results[7] = fnv
	results[8] = 0

	raw := unsafe.Slice((*byte)(unsafe.Pointer(&results[0])), len(results)*4)
	js.CopyBytesToJS(asUint8Array(resultsJs), raw)
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("regex_scan", js.FuncOf(regexScan))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)

	<-done
}
