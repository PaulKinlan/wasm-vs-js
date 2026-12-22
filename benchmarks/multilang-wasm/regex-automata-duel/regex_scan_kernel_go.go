// regex-automata-duel-demo Go/Wasm kernel (Track A) — exact mirror of
// regex_scan_kernel.dart and regex_scan_kernel.c.
//
// Walks the 20 precompiled DFA tables embedded in the frozen 1,163,248-byte
// RXA1 fixture over the 1,048,576-byte BMP-only ASCII corpus, hashes every
// emitted (patternId, startCP, endCP) tuple into an FNV-1a stream, and writes
// the nine u32 result words. The fixture is copied into Go memory before
// timing (stage_regex_scan), as the linear-memory variants have it in their
// memory; the result words are read back with read_regex_scan_out.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const fixtureMagic uint32 = 0x31415852

var (
	uint8ArrayCtor js.Value

	// The staged fixture, its length as the caller gave it, and the nine
	// result words the scan writes.
	regexFixture    []byte
	regexFixtureLen int
	regexResults    []uint32
)

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func u32AsBytes(s []uint32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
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

// stageRegexScan copies the fixture into Go memory and allocates the result
// words. The harness calls it once, before timing, the way it writes the
// fixture into a linear-memory module. Of the results argument only the
// length is used.
func stageRegexScan(fixtureJs, resultsJs js.Value, fixtureLen int) {
	n := fixtureLen
	if n < 0 {
		n = 0
	}
	regexFixture = make([]byte, n)
	js.CopyBytesToGo(regexFixture, fixtureJs)
	regexFixtureLen = fixtureLen
	regexResults = make([]uint32, resultsJs.Length())
}

// regexScanStaged is the timed entry point: the scan on the staged fixture.
// It is a Wasm export, which the page calls directly, like a C export. A
// function published through js.FuncOf is dispatched through wasm_exec.js and
// the Go scheduler on every call; only the entry points that run once go
// that way. The scan does not modify the fixture, so nothing is restored.
//
//go:wasmexport regex_scan_staged
func regexScanStaged() int32 {
	return regexScan(regexFixture, regexResults, regexFixtureLen)
}

// readRegexScanOut copies the result words of the last run to the caller,
// for the output check.
func readRegexScanOut(resultsJs js.Value) {
	js.CopyBytesToJS(asUint8Array(resultsJs), u32AsBytes(regexResults))
}

// regexScan is the kernel, a mirror of regex_scan_kernel.c.
func regexScan(b []byte, results []uint32, fixtureLen int) int32 {
	if fixtureLen < 12 {
		return -1
	}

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

	results[0] = matchesFound
	results[1] = uint32(patternCount)
	results[2] = uint32(corpusLen) * uint32(patternCount)
	results[3] = capturesExtracted
	results[4] = boundaryCrossings
	results[5] = uint32(fixtureLen)
	results[6] = uint32(corpusLen)
	results[7] = fnv
	results[8] = 0
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	// regex_scan stages, runs and reads back in one call, for callers that
	// pass their arrays along. Nothing times it.
	regexFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageRegexScan(args[0], args[1], args[2].Int())
		status := regexScanStaged()
		readRegexScanOut(args[1])
		return status
	})
	stageRegexFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageRegexScan(args[0], args[1], args[2].Int())
		return nil
	})
	readRegexOutFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		readRegexScanOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("regex_scan", regexFn)
	obj.Set("stage_regex_scan", stageRegexFn)
	obj.Set("read_regex_scan_out", readRegexOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	regexFn.Release()
	stageRegexFn.Release()
	readRegexOutFn.Release()
	disposeFn.Release()
}
