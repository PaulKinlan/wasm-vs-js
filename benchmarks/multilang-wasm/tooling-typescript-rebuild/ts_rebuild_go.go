// tooling-typescript-rebuild Go (GOOS=js GOARCH=wasm) Track A kernel — exact
// mirror of ts_rebuild.dart / ts_rebuild.c.
//
// 1,000-module TypeScript incremental rebuild: reverse-dependency CSR graph +
// BFS invalidation (270 modules), byte-level lexing, type stripping, symbol
// arity validation, JS bundle emission, and FNV-1a digest (oracle 0x09e2b833).
//
// Results (u32 words written to caller-provided Uint32Array):
//   [0] module_count (=1000)      [1] rebuilt_modules (=270)
//   [2] stripped_decls (=4857)    [3] exported_symbols (=810)
//   [4] bundle_bytes (=158841)    [5] bundle_hash (=0x09e2b833)

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	maxInput   = 1572864
	maxOutput  = 524288
	maxModules = 1024
	maxEdges   = 8192
	maxTokens  = 1024
	symCap     = 4096
	symMask    = 4095

	tokIdent  = 1
	tokNumber = 2
	tokString = 3
	tokPunct  = 4
)

var (
	uint8ArrayCtor = js.Global().Get("Uint8Array")

	kwImport    = []byte("import")
	kwType      = []byte("type")
	kwInterface = []byte("interface")
	kwExport    = []byte("export")
	kwFunction  = []byte("function")
	kwConst     = []byte("const")
	kwLet       = []byte("let")
	kwVar       = []byte("var")
)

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

func isIdentStart(b byte) bool {
	return (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || b == 95 || b == 36
}

func isIdentCont(b byte) bool {
	return isIdentStart(b) || (b >= 48 && b <= 57)
}

func isDigit(b byte) bool {
	return b >= 48 && b <= 57
}

func isWordTok(kind uint8) bool {
	return kind == tokIdent || kind == tokNumber
}

type tsRebuildKernel struct {
	inBuf []byte
	out   []byte

	modImpStart [maxModules]int
	modImpCount [maxModules]int
	modImpIds   [maxEdges]int
	modSrcOff   [maxModules]int
	modSrcLen   [maxModules]int

	revDeg    [maxModules]int
	revHead   [maxModules + 1]int
	revCursor [maxModules]int
	revEdges  [maxEdges]int

	visited  [maxModules]uint8
	queueBuf [maxModules]int

	symHash  [symCap]uint32
	symArity [symCap]uint16
	symKind  [symCap]uint8
	symUsed  [symCap]uint8

	tokKind [maxTokens]uint8
	tokOff  [maxTokens]int
	tokLen  [maxTokens]int
	digits  [10]byte

	outPos   int
	lastKind uint8
	lastByte byte
	inputLen int
	results  [6]uint32
}

var globalTsRebuild *tsRebuildKernel

func newTsRebuildKernel() *tsRebuildKernel {
	return &tsRebuildKernel{
		inBuf: make([]byte, maxInput),
		out:   make([]byte, maxOutput),
	}
}

func (k *tsRebuildKernel) readLe32(off int) uint32 {
	b := k.inBuf
	return uint32(b[off]) |
		(uint32(b[off+1]) << 8) |
		(uint32(b[off+2]) << 16) |
		(uint32(b[off+3]) << 24)
}

func (k *tsRebuildKernel) fnv1aSlice(off, length int) uint32 {
	var h uint32 = 0x811c9dc5
	b := k.inBuf
	for i := 0; i < length; i++ {
		h = (h ^ uint32(b[off+i])) * 0x01000193
	}
	return h
}

func (k *tsRebuildKernel) symInsert(h uint32, arity uint16, kind uint8) {
	slot := int(h & symMask)
	for step := 0; step < symCap; step++ {
		if k.symUsed[slot] == 0 || k.symHash[slot] == h {
			k.symUsed[slot] = 1
			k.symHash[slot] = h
			k.symArity[slot] = arity
			k.symKind[slot] = kind
			return
		}
		slot = (slot + 1) & symMask
	}
}

func (k *tsRebuildKernel) symLookup(h uint32) int {
	slot := int(h & symMask)
	for step := 0; step < symCap; step++ {
		if k.symUsed[slot] == 0 {
			return -1
		}
		if k.symHash[slot] == h {
			return slot
		}
		slot = (slot + 1) & symMask
	}
	return -1
}

func (k *tsRebuildKernel) emitByte(b byte) {
	if k.outPos < maxOutput {
		k.out[k.outPos] = b
		k.outPos++
	}
}

func (k *tsRebuildKernel) emitBanner(modId int) {
	k.emitByte(47)
	k.emitByte(42)
	k.emitByte(109)
	dlen := 0
	v := modId
	if v == 0 {
		k.digits[dlen] = 48
		dlen++
	} else {
		for v > 0 {
			k.digits[dlen] = byte(48 + (v % 10))
			dlen++
			v /= 10
		}
	}
	for i := dlen; i > 0; i-- {
		k.emitByte(k.digits[i-1])
	}
	k.emitByte(42)
	k.emitByte(47)
	k.emitByte(10)
}

func (k *tsRebuildKernel) tokEq(ti int, kw []byte) bool {
	kwLen := len(kw)
	if k.tokKind[ti] != tokIdent || k.tokLen[ti] != kwLen {
		return false
	}
	off := k.tokOff[ti]
	b := k.inBuf
	for i := 0; i < kwLen; i++ {
		if b[off+i] != kw[i] {
			return false
		}
	}
	return true
}

func (k *tsRebuildKernel) tokIsPunct(ti int, ch byte) bool {
	return k.tokKind[ti] == tokPunct && k.inBuf[k.tokOff[ti]] == ch
}

func (k *tsRebuildKernel) skipTypeUntil(startTi, ntok, mode int) int {
	ti := startTi
	dParen := 0
	dBrace := 0
	dBrack := 0
	dAngle := 0
	for ti < ntok {
		if k.tokKind[ti] == tokPunct {
			c := k.inBuf[k.tokOff[ti]]
			if dParen == 0 && dBrace == 0 && dBrack == 0 && dAngle == 0 {
				if mode == 0 && (c == 44 || c == 41 || c == 61) {
					break
				}
				if mode == 1 && (c == 123 || c == 59) {
					break
				}
				if mode == 2 && (c == 61 || c == 59 || c == 44) {
					break
				}
				if mode == 3 && c == 59 {
					break
				}
			}
			if c == 40 {
				dParen++
			} else if c == 41 && dParen > 0 {
				dParen--
			} else if c == 123 {
				dBrace++
			} else if c == 125 && dBrace > 0 {
				dBrace--
			} else if c == 91 {
				dBrack++
			} else if c == 93 && dBrack > 0 {
				dBrack--
			} else if c == 60 {
				dAngle++
			} else if c == 62 && dAngle > 0 {
				dAngle--
			}
		}
		ti++
	}
	return ti
}

func (k *tsRebuildKernel) emitToken(ti int) {
	kind := k.tokKind[ti]
	off := k.tokOff[ti]
	length := k.tokLen[ti]
	firstB := k.inBuf[off]
	if k.lastByte != 0 {
		if (isWordTok(k.lastKind) && isWordTok(kind)) ||
			(k.lastByte == 43 && firstB == 43) ||
			(k.lastByte == 45 && firstB == 45) {
			k.emitByte(32)
		}
	}
	for p := 0; p < length; p++ {
		k.emitByte(k.inBuf[off+p])
	}
	k.lastKind = kind
	k.lastByte = k.inBuf[off+length-1]
	if kind == tokPunct && (firstB == 59 || firstB == 123 || firstB == 125) {
		k.emitByte(10)
		k.lastKind = 0
		k.lastByte = 0
	}
}

func (k *tsRebuildKernel) failZero() int32 {
	k.results = [6]uint32{}
	return 0
}

func (k *tsRebuildKernel) stageTsRebuild(inputJs js.Value, inputLen int) {
	k.inputLen = inputLen
	if inputLen >= 8 && inputLen <= maxInput {
		js.CopyBytesToGo(k.inBuf[:inputLen], inputJs)
	}
}

func (k *tsRebuildKernel) runTsRebuild() int32 {
	k.outPos = 0
	inputLen := k.inputLen

	if inputLen < 8 || inputLen > maxInput {
		return k.failZero()
	}

	moduleCount := int(k.readLe32(0))
	editedId := int(k.readLe32(4))
	if moduleCount == 0 || moduleCount > maxModules || editedId >= moduleCount {
		return k.failZero()
	}

	for m := 0; m < moduleCount; m++ {
		k.revDeg[m] = 0
		k.visited[m] = 0
	}

	pos := 8
	totalEdges := 0
	for m := 0; m < moduleCount; m++ {
		if pos+4 > inputLen {
			return k.failZero()
		}
		impCount := int(k.readLe32(pos))
		pos += 4
		if impCount > 16 || pos+impCount*4+8 > inputLen || totalEdges+impCount > maxEdges {
			return k.failZero()
		}
		k.modImpStart[m] = totalEdges
		k.modImpCount[m] = impCount
		for j := 0; j < impCount; j++ {
			dep := int(k.readLe32(pos))
			pos += 4
			if dep >= moduleCount {
				return k.failZero()
			}
			k.modImpIds[totalEdges] = dep
			totalEdges++
			k.revDeg[dep]++
		}
		srcOff := int(k.readLe32(pos))
		pos += 4
		srcLen := int(k.readLe32(pos))
		pos += 4
		if srcOff > inputLen || srcLen > inputLen-srcOff {
			return k.failZero()
		}
		k.modSrcOff[m] = srcOff
		k.modSrcLen[m] = srcLen
	}

	// Build CSR reverse-dependency adjacency graph
	sum := 0
	for m := 0; m < moduleCount; m++ {
		k.revHead[m] = sum
		k.revCursor[m] = sum
		sum += k.revDeg[m]
	}
	k.revHead[moduleCount] = sum

	for m := 0; m < moduleCount; m++ {
		start := k.modImpStart[m]
		cnt := k.modImpCount[m]
		for j := 0; j < cnt; j++ {
			dep := k.modImpIds[start+j]
			k.revEdges[k.revCursor[dep]] = m
			k.revCursor[dep]++
		}
	}

	// BFS from editedId
	qHead := 0
	qTail := 0
	k.visited[editedId] = 1
	k.queueBuf[qTail] = editedId
	qTail++

	for qHead < qTail {
		cur := k.queueBuf[qHead]
		qHead++
		eStart := k.revHead[cur]
		eEnd := k.revHead[cur+1]
		for e := eStart; e < eEnd; e++ {
			nxt := k.revEdges[e]
			if k.visited[nxt] == 0 {
				k.visited[nxt] = 1
				k.queueBuf[qTail] = nxt
				qTail++
			}
		}
	}
	rebuiltModules := qTail

	clear(k.symUsed[:])

	strippedDecls := 0
	exportedSymbols := 0
	validationErrors := 0
	inBuf := k.inBuf

	for m := 0; m < moduleCount; m++ {
		if k.visited[m] == 0 {
			continue
		}

		start := k.modSrcOff[m]
		end := start + k.modSrcLen[m]
		ntok := 0
		i := start

		for i < end && ntok < maxTokens {
			b := inBuf[i]
			if isWs(b) {
				i++
			} else if b == 47 && i+1 < end && inBuf[i+1] == 47 {
				i += 2
				for i < end && inBuf[i] != 10 && inBuf[i] != 13 {
					i++
				}
			} else if b == 47 && i+1 < end && inBuf[i+1] == 42 {
				i += 2
				for i+1 < end && !(inBuf[i] == 42 && inBuf[i+1] == 47) {
					i++
				}
				if i+1 < end {
					i += 2
				} else {
					i = end
				}
			} else if b == 34 || b == 39 {
				q := b
				s0 := i
				i++
				for i < end {
					c := inBuf[i]
					i++
					if c == 92 && i < end {
						i++
					} else if c == q {
						break
					}
				}
				k.tokKind[ntok] = tokString
				k.tokOff[ntok] = s0
				k.tokLen[ntok] = i - s0
				ntok++
			} else if isIdentStart(b) {
				s0 := i
				i++
				for i < end && isIdentCont(inBuf[i]) {
					i++
				}
				k.tokKind[ntok] = tokIdent
				k.tokOff[ntok] = s0
				k.tokLen[ntok] = i - s0
				ntok++
			} else if isDigit(b) {
				s0 := i
				i++
				for i < end && (isIdentCont(inBuf[i]) || inBuf[i] == 46) {
					i++
				}
				k.tokKind[ntok] = tokNumber
				k.tokOff[ntok] = s0
				k.tokLen[ntok] = i - s0
				ntok++
			} else {
				k.tokKind[ntok] = tokPunct
				k.tokOff[ntok] = i
				k.tokLen[ntok] = 1
				ntok++
				i++
			}
		}

		k.emitBanner(m)

		k.lastKind = 0
		k.lastByte = 0
		braceDepth := 0
		ti := 0

		for ti < ntok {
			// 1. import type ... ;
			if braceDepth == 0 &&
				k.tokEq(ti, kwImport) &&
				ti+1 < ntok &&
				k.tokEq(ti+1, kwType) {
				strippedDecls++
				ti += 2
				for ti < ntok && !k.tokIsPunct(ti, 59) {
					ti++
				}
				if ti < ntok {
					ti++
				}
				continue
			}

			// 2. [export] interface Name ... { ... }
			if braceDepth == 0 &&
				(k.tokEq(ti, kwInterface) ||
					(k.tokEq(ti, kwExport) && ti+1 < ntok && k.tokEq(ti+1, kwInterface))) {
				strippedDecls++
				if k.tokEq(ti, kwExport) {
					ti++
				}
				ti++
				for ti < ntok && !k.tokIsPunct(ti, 123) {
					ti++
				}
				if ti < ntok {
					depth := 1
					ti++
					for ti < ntok && depth > 0 {
						if k.tokIsPunct(ti, 123) {
							depth++
						} else if k.tokIsPunct(ti, 125) {
							depth--
						}
						ti++
					}
				}
				continue
			}

			// 3. [export] type Name = ... ;
			if braceDepth == 0 &&
				(k.tokEq(ti, kwType) ||
					(k.tokEq(ti, kwExport) && ti+1 < ntok && k.tokEq(ti+1, kwType))) {
				strippedDecls++
				if k.tokEq(ti, kwExport) {
					ti++
				}
				ti++
				ti = k.skipTypeUntil(ti, ntok, 3)
				if ti < ntok && k.tokIsPunct(ti, 59) {
					ti++
				}
				continue
			}

			// 4. [export] function name(params): RetType {
			if k.tokEq(ti, kwFunction) ||
				(k.tokEq(ti, kwExport) && ti+1 < ntok && k.tokEq(ti+1, kwFunction)) {
				isExport := k.tokEq(ti, kwExport)
				if isExport {
					exportedSymbols++
					k.emitToken(ti)
					ti++
				}
				k.emitToken(ti)
				ti++
				var fnHash uint32
				if ti < ntok && k.tokKind[ti] == tokIdent {
					fnHash = k.fnv1aSlice(k.tokOff[ti], k.tokLen[ti])
					k.emitToken(ti)
					ti++
				} else {
					validationErrors++
					continue
				}
				if ti < ntok && k.tokIsPunct(ti, 40) {
					k.emitToken(ti)
					ti++
					var paramCount uint16
					for ti < ntok && !k.tokIsPunct(ti, 41) {
						if k.tokKind[ti] == tokIdent {
							paramCount++
							k.emitToken(ti)
							ti++
							if ti < ntok && k.tokIsPunct(ti, 63) {
								ti++
							}
							if ti < ntok && k.tokIsPunct(ti, 58) {
								strippedDecls++
								ti = k.skipTypeUntil(ti+1, ntok, 0)
							}
							if ti < ntok && k.tokIsPunct(ti, 61) {
								k.emitToken(ti)
								ti++
								dp := 0
								for ti < ntok {
									if k.tokKind[ti] == tokPunct {
										c := inBuf[k.tokOff[ti]]
										if dp == 0 && (c == 44 || c == 41) {
											break
										}
										if c == 40 || c == 123 || c == 91 {
											dp++
										} else if (c == 41 || c == 125 || c == 93) && dp > 0 {
											dp--
										}
									}
									k.emitToken(ti)
									ti++
								}
							}
							if ti < ntok && k.tokIsPunct(ti, 44) {
								k.emitToken(ti)
								ti++
							}
						} else {
							validationErrors++
							k.emitToken(ti)
							ti++
						}
					}
					if ti < ntok && k.tokIsPunct(ti, 41) {
						k.emitToken(ti)
						ti++
					} else {
						validationErrors++
					}
					if isExport {
						k.symInsert(fnHash, paramCount, 1)
					}
				}
				if ti < ntok && k.tokIsPunct(ti, 58) {
					strippedDecls++
					ti = k.skipTypeUntil(ti+1, ntok, 1)
				}
				continue
			}

			// 5. [export] (const | let | var) ident [: Type] = ...
			isVarDecl := k.tokEq(ti, kwConst) || k.tokEq(ti, kwLet) || k.tokEq(ti, kwVar)
			isExportVar := k.tokEq(ti, kwExport) &&
				ti+1 < ntok &&
				(k.tokEq(ti+1, kwConst) || k.tokEq(ti+1, kwLet) || k.tokEq(ti+1, kwVar))
			if isVarDecl || isExportVar {
				if isExportVar {
					exportedSymbols++
					k.emitToken(ti)
					ti++
				}
				k.emitToken(ti)
				ti++
				if ti < ntok && k.tokKind[ti] == tokIdent {
					if isExportVar {
						k.symInsert(k.fnv1aSlice(k.tokOff[ti], k.tokLen[ti]), 0, 2)
					}
					k.emitToken(ti)
					ti++
					if ti < ntok && k.tokIsPunct(ti, 58) {
						strippedDecls++
						ti = k.skipTypeUntil(ti+1, ntok, 2)
					}
				}
				continue
			}

			// 6. Validate call-site symbol arity against rebuilt export symbol table
			if k.tokKind[ti] == tokIdent &&
				ti+1 < ntok &&
				k.tokIsPunct(ti+1, 40) &&
				!(ti > 0 && k.tokIsPunct(ti-1, 46)) {
				slot := k.symLookup(k.fnv1aSlice(k.tokOff[ti], k.tokLen[ti]))
				if slot >= 0 && k.symKind[slot] == 1 {
					p := ti + 2
					var argCount uint16
					if p < ntok && !k.tokIsPunct(p, 41) {
						argCount = 1
						dp := 0
						for p < ntok {
							if k.tokKind[p] == tokPunct {
								c := inBuf[k.tokOff[p]]
								if dp == 0 && c == 41 {
									break
								}
								if dp == 0 && c == 44 {
									argCount++
								} else if c == 40 || c == 123 || c == 91 {
									dp++
								} else if (c == 41 || c == 125 || c == 93) && dp > 0 {
									dp--
								}
							}
							p++
						}
					}
					if argCount != k.symArity[slot] {
						validationErrors++
					}
				}
			}

			if k.tokIsPunct(ti, 123) {
				braceDepth++
			} else if k.tokIsPunct(ti, 125) && braceDepth > 0 {
				braceDepth--
			}

			k.emitToken(ti)
			ti++
		}
	}

	if validationErrors != 0 {
		return k.failZero()
	}

	var bundleHash uint32 = 0x811c9dc5
	out := k.out[:k.outPos]
	for i := 0; i < len(out); i++ {
		bundleHash = (bundleHash ^ uint32(out[i])) * 0x01000193
	}

	k.results[0] = uint32(moduleCount)
	k.results[1] = uint32(rebuiltModules)
	k.results[2] = uint32(strippedDecls)
	k.results[3] = uint32(exportedSymbols)
	k.results[4] = uint32(k.outPos)
	k.results[5] = bundleHash
	return int32(k.outPos)
}

//go:wasmexport ts_rebuild_staged
func tsRebuildStaged() int32 {
	return globalTsRebuild.runTsRebuild()
}

//go:wasmexport ts_rebuild_out
func tsRebuildOut(i uint32) uint32 {
	return globalTsRebuild.results[i]
}

func (k *tsRebuildKernel) tsRebuild(
	inputJs js.Value,
	resultsJs js.Value,
	inputLen int,
) int {
	k.stageTsRebuild(inputJs, inputLen)
	outPos := k.runTsRebuild()
	copyU32ToJS(resultsJs, k.results[:])
	return int(outPos)
}

func main() {
	done := make(chan struct{})
	disposed := false
	globalTsRebuild = newTsRebuildKernel()

	stageFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		globalTsRebuild.stageTsRebuild(args[0], args[2].Int())
		return nil
	})
	legacyFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		return globalTsRebuild.tsRebuild(args[0], args[1], args[2].Int())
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
	obj.Set("stage_ts_rebuild", stageFn)
	obj.Set("ts_rebuild", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
