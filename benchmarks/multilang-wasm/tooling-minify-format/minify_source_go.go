// tooling-minify-format Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror
// of minify_source.dart / minify_source.c.
//
// 72-file (~507 KiB) JS, CSS, and HTML byte-level lexer, comment stripper, and
// whitespace normalizer, folding output bytes into FNV-1a (oracle 0x30152841).
//
// Results (u32 words written to caller-provided Uint32Array):
//   [0] input_len (=518512)        [1] out_pos (=332216)
//   [2] comments_stripped (=2568)  [3] token_count (=71208)
//   [4] output_hash (=0x30152841)

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	maxInput  = 786432
	maxOutput = 786432
	kindJs    = 0
	kindCss   = 1
	kindHtml  = 2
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

func isWs(b byte) bool {
	return b == 32 || b == 9 || b == 10 || b == 13 || b == 12
}

func isIdent(b byte) bool {
	return (b >= 97 && b <= 122) ||
		(b >= 65 && b <= 90) ||
		(b >= 48 && b <= 57) ||
		b == 95 ||
		b == 36 ||
		b >= 128
}

func toLower(b byte) byte {
	if b >= 65 && b <= 90 {
		return b + 32
	}
	return b
}

func isCssPunct(b byte) bool {
	return b == 123 || b == 125 || b == 58 || b == 59 || b == 44 || b == 62 || b == 43 || b == 126
}

func readLe32(buf []byte, off int) uint32 {
	return uint32(buf[off]) |
		(uint32(buf[off+1]) << 8) |
		(uint32(buf[off+2]) << 16) |
		(uint32(buf[off+3]) << 24)
}

func matchCiPreOpen(src []byte, pos, end int) bool {
	if pos+4 > end {
		return false
	}
	if src[pos] != 60 ||
		toLower(src[pos+1]) != 112 ||
		toLower(src[pos+2]) != 114 ||
		toLower(src[pos+3]) != 101 {
		return false
	}
	if pos+4 == end {
		return true
	}
	next := src[pos+4]
	return next == 62 || isWs(next) || next == 47
}

func matchCiPreClose(src []byte, pos, end int) bool {
	if pos+6 > end {
		return false
	}
	return src[pos] == 60 &&
		src[pos+1] == 47 &&
		toLower(src[pos+2]) == 112 &&
		toLower(src[pos+3]) == 114 &&
		toLower(src[pos+4]) == 101 &&
		src[pos+5] == 62
}

type minifySourceKernel struct {
	inBuf            []byte
	out              []byte
	outPos           int
	commentsStripped int
	tokenCount       int
	inputLen         int
	results          [5]uint32
}

var globalMinify *minifySourceKernel

func newMinifySourceKernel() *minifySourceKernel {
	return &minifySourceKernel{
		inBuf: make([]byte, maxInput),
		out:   make([]byte, maxOutput),
	}
}

func (k *minifySourceKernel) emit(b byte) {
	if k.outPos < maxOutput {
		k.out[k.outPos] = b
		k.outPos++
	}
}

func (k *minifySourceKernel) minifyJs(src []byte, start, end int) {
	i := start
	var lastByte byte
	pendingSpace := false

	for i < end {
		b := src[i]
		if isWs(b) {
			for i < end && isWs(src[i]) {
				i++
			}
			pendingSpace = true
		} else if b == 47 && i+1 < end && src[i+1] == 47 {
			k.commentsStripped++
			i += 2
			for i < end && src[i] != 10 && src[i] != 13 {
				i++
			}
			pendingSpace = true
		} else if b == 47 && i+1 < end && src[i+1] == 42 {
			k.commentsStripped++
			i += 2
			for i+1 < end && !(src[i] == 42 && src[i+1] == 47) {
				i++
			}
			if i+1 < end {
				i += 2
			} else {
				i = end
			}
			pendingSpace = true
		} else if b == 39 || b == 34 || b == 96 {
			q := b
			if pendingSpace && lastByte != 0 {
				if (isIdent(lastByte) && isIdent(q)) ||
					(lastByte == 43 && q == 43) ||
					(lastByte == 45 && q == 45) ||
					(lastByte == 47 && q == 47) {
					k.emit(32)
				}
			}
			pendingSpace = false
			k.tokenCount++
			k.emit(q)
			i++
			for i < end {
				c := src[i]
				i++
				k.emit(c)
				if c == 92 && i < end {
					k.emit(src[i])
					i++
				} else if c == q {
					break
				}
			}
			lastByte = q
			pendingSpace = false
		} else if isIdent(b) {
			if pendingSpace && lastByte != 0 {
				if (isIdent(lastByte) && isIdent(b)) ||
					(lastByte == 43 && b == 43) ||
					(lastByte == 45 && b == 45) ||
					(lastByte == 47 && b == 47) {
					k.emit(32)
				}
			}
			pendingSpace = false
			k.tokenCount++
			for i < end && isIdent(src[i]) {
				c := src[i]
				i++
				k.emit(c)
				lastByte = c
			}
			pendingSpace = false
		} else {
			if pendingSpace && lastByte != 0 {
				if (isIdent(lastByte) && isIdent(b)) ||
					(lastByte == 43 && b == 43) ||
					(lastByte == 45 && b == 45) ||
					(lastByte == 47 && b == 47) {
					k.emit(32)
				}
			}
			pendingSpace = false
			k.tokenCount++
			k.emit(b)
			lastByte = b
			i++
			pendingSpace = false
		}
	}
}

func (k *minifySourceKernel) minifyCss(src []byte, start, end int) {
	i := start
	var lastByte byte
	pendingSpace := false

	for i < end {
		b := src[i]
		if isWs(b) {
			for i < end && isWs(src[i]) {
				i++
			}
			pendingSpace = true
		} else if b == 47 && i+1 < end && src[i+1] == 42 {
			k.commentsStripped++
			i += 2
			for i+1 < end && !(src[i] == 42 && src[i+1] == 47) {
				i++
			}
			if i+1 < end {
				i += 2
			} else {
				i = end
			}
			pendingSpace = true
		} else if b == 39 || b == 34 {
			q := b
			if pendingSpace && lastByte != 0 && !isCssPunct(lastByte) && !isCssPunct(q) {
				k.emit(32)
			}
			pendingSpace = false
			k.tokenCount++
			k.emit(q)
			i++
			for i < end {
				c := src[i]
				i++
				k.emit(c)
				if c == 92 && i < end {
					k.emit(src[i])
					i++
				} else if c == q {
					break
				}
			}
			lastByte = q
			pendingSpace = false
		} else if isCssPunct(b) {
			pendingSpace = false
			k.tokenCount++
			k.emit(b)
			lastByte = b
			i++
		} else {
			if pendingSpace && lastByte != 0 && !isCssPunct(lastByte) && !isCssPunct(b) {
				k.emit(32)
			}
			pendingSpace = false
			k.tokenCount++
			for i < end &&
				!isWs(src[i]) &&
				!isCssPunct(src[i]) &&
				src[i] != 39 &&
				src[i] != 34 &&
				!(src[i] == 47 && i+1 < end && src[i+1] == 42) {
				c := src[i]
				i++
				k.emit(c)
				lastByte = c
			}
			pendingSpace = false
		}
	}
}

func (k *minifySourceKernel) minifyHtml(src []byte, start, end int) {
	i := start
	for i < end {
		if i+4 <= end &&
			src[i] == 60 &&
			src[i+1] == 33 &&
			src[i+2] == 45 &&
			src[i+3] == 45 {
			k.commentsStripped++
			i += 4
			for i+2 < end && !(src[i] == 45 && src[i+1] == 45 && src[i+2] == 62) {
				i++
			}
			if i+2 < end {
				i += 3
			} else {
				i = end
			}
		} else if matchCiPreOpen(src, i, end) {
			k.tokenCount++
			k.emit(src[i])
			i++
			for i < end {
				if matchCiPreClose(src, i, end) {
					for j := 0; j < 6; j++ {
						k.emit(src[i])
						i++
					}
					k.tokenCount++
					break
				}
				k.emit(src[i])
				i++
			}
		} else if src[i] == 60 {
			k.tokenCount++
			k.emit(60)
			i++
			var lastTagByte byte = 60
			tagPendingSpace := false
			for i < end {
				c := src[i]
				if c == 62 {
					k.emit(62)
					i++
					break
				} else if isWs(c) {
					for i < end && isWs(src[i]) {
						i++
					}
					tagPendingSpace = true
				} else if c == 61 {
					tagPendingSpace = false
					k.emit(61)
					lastTagByte = 61
					i++
				} else if c == 34 || c == 39 {
					q := c
					if tagPendingSpace && lastTagByte != 60 && lastTagByte != 61 {
						k.emit(32)
					}
					tagPendingSpace = false
					k.emit(q)
					i++
					for i < end {
						sc := src[i]
						i++
						k.emit(sc)
						if sc == q {
							break
						}
					}
					lastTagByte = q
				} else {
					if tagPendingSpace && lastTagByte != 60 && lastTagByte != 61 {
						k.emit(32)
					}
					tagPendingSpace = false
					k.emit(c)
					lastTagByte = c
					i++
				}
			}
		} else {
			textStart := i
			textEnd := i
			for textEnd < end && src[textEnd] != 60 {
				textEnd++
			}
			p := textStart
			leadHasNl := false
			for p < textEnd && isWs(src[p]) {
				if src[p] == 10 || src[p] == 13 {
					leadHasNl = true
				}
				p++
			}
			if p < textEnd {
				q := textEnd
				trailHasNl := false
				for q > p && isWs(src[q-1]) {
					if src[q-1] == 10 || src[q-1] == 13 {
						trailHasNl = true
					}
					q--
				}
				k.tokenCount++
				if p > textStart && !leadHasNl {
					k.emit(32)
				}
				inWs := false
				for j := p; j < q; j++ {
					c := src[j]
					if isWs(c) {
						if !inWs {
							k.emit(32)
							inWs = true
						}
					} else {
						k.emit(c)
						inWs = false
					}
				}
				if q < textEnd && !trailHasNl {
					k.emit(32)
				}
			}
			i = textEnd
		}
	}
}

func (k *minifySourceKernel) stageMinifySource(inputJs js.Value, inputLen int) {
	k.inputLen = inputLen
	if inputLen >= 4 && inputLen <= maxInput {
		js.CopyBytesToGo(k.inBuf[:inputLen], inputJs)
	}
}

func (k *minifySourceKernel) runMinifySource() int32 {
	k.outPos = 0
	k.commentsStripped = 0
	k.tokenCount = 0
	inputLen := k.inputLen

	if inputLen < 4 || inputLen > maxInput {
		k.results = [5]uint32{}
		return 0
	}

	inputBuf := k.inBuf[:inputLen]

	numFiles := int(readLe32(inputBuf, 0))
	if numFiles > (inputLen-4)/12 {
		k.results = [5]uint32{}
		return 0
	}

	for f := 0; f < numFiles; f++ {
		hdr := 4 + f*12
		kind := int(readLe32(inputBuf, hdr))
		off := int(readLe32(inputBuf, hdr+4))
		flen := int(readLe32(inputBuf, hdr+8))
		if off > inputLen || flen > inputLen-off {
			break
		}
		if f > 0 {
			k.emit(10)
		}
		end := off + flen
		if kind == kindJs {
			k.minifyJs(inputBuf, off, end)
		} else if kind == kindCss {
			k.minifyCss(inputBuf, off, end)
		} else if kind == kindHtml {
			k.minifyHtml(inputBuf, off, end)
		}
	}

	var hash uint32 = 0x811c9dc5
	out := k.out[:k.outPos]
	for i := 0; i < len(out); i++ {
		hash = (hash ^ uint32(out[i])) * 0x01000193
	}

	k.results[0] = uint32(inputLen)
	k.results[1] = uint32(k.outPos)
	k.results[2] = uint32(k.commentsStripped)
	k.results[3] = uint32(k.tokenCount)
	k.results[4] = hash
	return int32(k.outPos)
}

//go:wasmexport minify_source_staged
func minifySourceStaged() int32 {
	return globalMinify.runMinifySource()
}

//go:wasmexport minify_source_out
func minifySourceOut(i uint32) uint32 {
	return globalMinify.results[i]
}

func (k *minifySourceKernel) minifySource(
	inputJs js.Value,
	resultsJs js.Value,
	inputLen int,
) int {
	k.stageMinifySource(inputJs, inputLen)
	outPos := k.runMinifySource()
	copyU32ToJS(resultsJs, k.results[:])
	return int(outPos)
}

func main() {
	done := make(chan struct{})
	disposed := false
	globalMinify = newMinifySourceKernel()

	stageFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		globalMinify.stageMinifySource(args[0], args[2].Int())
		return nil
	})
	legacyFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		return globalMinify.minifySource(args[0], args[1], args[2].Int())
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
	obj.Set("stage_minify_source", stageFn)
	obj.Set("minify_source", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
