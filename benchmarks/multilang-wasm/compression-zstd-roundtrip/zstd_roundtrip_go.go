//go:build js && wasm

// compression-zstd-roundtrip Go (GOOS=js GOARCH=wasm) Track A kernel — exact
// mirror of zstd_roundtrip.c / zstd_roundtrip.dart.
//
// Compresses a 256 KiB web-IDE snapshot into the frozen Zstd-framed LZ77
// format (with xxHash32 content checksum), decompresses it, verifies exact
// byte-for-byte round-trip equality, and returns `compHash ^ restHash`
// (oracle: 0x5407d0ad).
package main

import (
	"encoding/binary"
	"math/bits"
	"syscall/js"
)

const (
	maxInput        = 262144
	maxCompressed   = maxInput + 4096
	maxBlockSize    = 131072
	maxSeqBuf       = 196608
	hashBits        = 14
	hashSize        = 1 << hashBits
	hashEmpty       = 0xFFFFFFFF
	maxOffset       = 65535
	zstdMagic       = 0xFD2FB528
	frameHeaderDesc = 0xA4
)

type zstdWorkspace struct {
	inputBuf      [maxInput]byte
	outputBuf     [maxInput]byte
	compressedBuf [maxCompressed]byte
	litBuf        [maxBlockSize]byte
	seqBuf        [maxSeqBuf]byte
	hashTable     [hashSize]uint32
	restoredLen   int
}

var (
	uint8ArrayCtor js.Value
	zws            zstdWorkspace

	// The length of the staged input, which is in zws.inputBuf.
	zstdInputLen int
)

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func readU32LE(buf []byte, pos int) uint32 {
	return binary.LittleEndian.Uint32(buf[pos : pos+4])
}

func writeU32LE(buf []byte, pos int, v uint32) {
	binary.LittleEndian.PutUint32(buf[pos:pos+4], v)
}

func xxhash32(buf []byte) uint32 {
	const (
		p1 uint32 = 0x9E3779B1
		p2 uint32 = 0x85EBCA77
		p3 uint32 = 0xC2B2AE3D
		p4 uint32 = 0x27D4EB2F
		p5 uint32 = 0x165667B1
	)
	length := len(buf)
	var h uint32
	p := 0

	if length >= 16 {
		v1 := p1
		v1 += p2
		v2 := p2
		var v3 uint32
		v4 := ^p1 + 1
		limit := length - 16
		for p <= limit {
			v1 = bits.RotateLeft32(v1+readU32LE(buf, p)*p2, 13) * p1
			p += 4
			v2 = bits.RotateLeft32(v2+readU32LE(buf, p)*p2, 13) * p1
			p += 4
			v3 = bits.RotateLeft32(v3+readU32LE(buf, p)*p2, 13) * p1
			p += 4
			v4 = bits.RotateLeft32(v4+readU32LE(buf, p)*p2, 13) * p1
			p += 4
		}
		h = bits.RotateLeft32(v1, 1) + bits.RotateLeft32(v2, 7) +
			bits.RotateLeft32(v3, 12) + bits.RotateLeft32(v4, 18)
	} else {
		h = p5
	}

	h += uint32(length)

	for p+4 <= length {
		h = bits.RotateLeft32(h+readU32LE(buf, p)*p3, 17) * p4
		p += 4
	}
	for p < length {
		h = bits.RotateLeft32(h+uint32(buf[p])*p5, 11) * p1
		p++
	}

	h ^= h >> 15
	h *= p2
	h ^= h >> 13
	h *= p3
	h ^= h >> 16
	return h
}

func fnv1a32(buf []byte) uint32 {
	h := uint32(2166136261)
	for _, b := range buf {
		h = (h ^ uint32(b)) * 16777619
	}
	return h
}

func hash4(src []byte, pos int) uint32 {
	return (readU32LE(src, pos) * 2654435761) >> (32 - hashBits)
}

func writeVarint(dst []byte, pos int, v uint32) int {
	for v >= 128 {
		dst[pos] = byte((v & 0x7F) | 0x80)
		pos++
		v >>= 7
	}
	dst[pos] = byte(v & 0x7F)
	pos++
	return pos
}

func (w *zstdWorkspace) compressFrame(srcAll []byte) int {
	inputLen := len(srcAll)
	writeU32LE(w.compressedBuf[:], 0, zstdMagic)
	w.compressedBuf[4] = frameHeaderDesc
	writeU32LE(w.compressedBuf[:], 5, uint32(inputLen))
	cpos := 9

	blockStart := 0
	for {
		remAll := inputLen - blockStart
		blockLen := remAll
		if blockLen > maxBlockSize {
			blockLen = maxBlockSize
		}
		lastBlock := uint32(0)
		if blockStart+blockLen == inputLen {
			lastBlock = 1
		}

		isRle := blockLen > 0
		if isRle {
			b0 := srcAll[blockStart]
			for i := 1; i < blockLen; i++ {
				if srcAll[blockStart+i] != b0 {
					isRle = false
					break
				}
			}
		}

		if isRle {
			bh := lastBlock | (1 << 1) | (uint32(blockLen) << 3)
			w.compressedBuf[cpos] = byte(bh)
			w.compressedBuf[cpos+1] = byte(bh >> 8)
			w.compressedBuf[cpos+2] = byte(bh >> 16)
			w.compressedBuf[cpos+3] = srcAll[blockStart]
			cpos += 4
		} else {
			for i := range w.hashTable {
				w.hashTable[i] = hashEmpty
			}

			rep0 := 1
			rep1 := 4
			litLen := 0
			seqBytes := 0
			seqCount := 0
			anchor := 0
			p := 0

			for p+4 <= blockLen {
				h := hash4(srcAll, blockStart+p)
				cand := w.hashTable[h]
				w.hashTable[h] = uint32(p)

				if cand != hashEmpty &&
					p > int(cand) &&
					p-int(cand) <= maxOffset &&
					srcAll[blockStart+int(cand)] == srcAll[blockStart+p] &&
					srcAll[blockStart+int(cand)+1] == srcAll[blockStart+p+1] &&
					srcAll[blockStart+int(cand)+2] == srcAll[blockStart+p+2] &&
					srcAll[blockStart+int(cand)+3] == srcAll[blockStart+p+3] {
					c := int(cand)
					offset := p - c
					ml := 4
					for p+ml < blockLen && srcAll[blockStart+c+ml] == srcAll[blockStart+p+ml] {
						ml++
					}

					ll := p - anchor
					copy(w.litBuf[litLen:litLen+ll], srcAll[blockStart+anchor:blockStart+anchor+ll])
					litLen += ll

					llCode := ll
					if llCode > 7 {
						llCode = 7
					}
					mlBase := ml - 4
					mlCode := mlBase
					if mlCode > 7 {
						mlCode = 7
					}

					var ofMode int
					if offset == rep0 {
						ofMode = 0
					} else if offset == rep1 {
						ofMode = 1
						rep1 = rep0
						rep0 = offset
					} else if offset <= 255 {
						ofMode = 2
						rep1 = rep0
						rep0 = offset
					} else {
						ofMode = 3
						rep1 = rep0
						rep0 = offset
					}

					w.seqBuf[seqBytes] = byte((llCode << 5) | (mlCode << 2) | ofMode)
					seqBytes++
					if llCode == 7 {
						seqBytes = writeVarint(w.seqBuf[:], seqBytes, uint32(ll-7))
					}
					if mlCode == 7 {
						seqBytes = writeVarint(w.seqBuf[:], seqBytes, uint32(mlBase-7))
					}
					if ofMode == 2 {
						w.seqBuf[seqBytes] = byte(offset)
						seqBytes++
					} else if ofMode == 3 {
						w.seqBuf[seqBytes] = byte(offset)
						w.seqBuf[seqBytes+1] = byte(offset >> 8)
						seqBytes += 2
					}

					seqCount++
					if p+5 <= blockLen {
						w.hashTable[hash4(srcAll, blockStart+p+1)] = uint32(p + 1)
					}
					p += ml
					anchor = p
				} else {
					p++
				}
			}

			remLit := blockLen - anchor
			copy(w.litBuf[litLen:litLen+remLit], srcAll[blockStart+anchor:blockStart+anchor+remLit])
			litLen += remLit

			payloadLen := 8 + litLen + seqBytes
			if payloadLen < blockLen {
				bh := lastBlock | (2 << 1) | (uint32(payloadLen) << 3)
				w.compressedBuf[cpos] = byte(bh)
				w.compressedBuf[cpos+1] = byte(bh >> 8)
				w.compressedBuf[cpos+2] = byte(bh >> 16)
				cpos += 3
				writeU32LE(w.compressedBuf[:], cpos, uint32(litLen))
				cpos += 4
				writeU32LE(w.compressedBuf[:], cpos, uint32(seqCount))
				cpos += 4
				copy(w.compressedBuf[cpos:cpos+litLen], w.litBuf[:litLen])
				cpos += litLen
				copy(w.compressedBuf[cpos:cpos+seqBytes], w.seqBuf[:seqBytes])
				cpos += seqBytes
			} else {
				bh := lastBlock | (uint32(blockLen) << 3)
				w.compressedBuf[cpos] = byte(bh)
				w.compressedBuf[cpos+1] = byte(bh >> 8)
				w.compressedBuf[cpos+2] = byte(bh >> 16)
				cpos += 3
				copy(w.compressedBuf[cpos:cpos+blockLen], srcAll[blockStart:blockStart+blockLen])
				cpos += blockLen
			}
		}

		blockStart += blockLen
		if blockStart >= inputLen {
			break
		}
	}

	checksum := xxhash32(srcAll)
	writeU32LE(w.compressedBuf[:], cpos, checksum)
	cpos += 4
	return cpos
}

func (w *zstdWorkspace) decompressFrame(compLen int) bool {
	if compLen < 13 {
		return false
	}
	if readU32LE(w.compressedBuf[:], 0) != zstdMagic {
		return false
	}
	if w.compressedBuf[4] != frameHeaderDesc {
		return false
	}
	expectedSize := int(readU32LE(w.compressedBuf[:], 5))
	if expectedSize > maxInput {
		return false
	}

	bodyEnd := compLen - 4
	cpos := 9
	opos := 0
	lastBlock := uint32(0)

	for lastBlock == 0 {
		if cpos+3 > bodyEnd {
			return false
		}
		bh := uint32(w.compressedBuf[cpos]) |
			(uint32(w.compressedBuf[cpos+1]) << 8) |
			(uint32(w.compressedBuf[cpos+2]) << 16)
		cpos += 3

		lastBlock = bh & 1
		blockType := (bh >> 1) & 3
		blockSize := int(bh >> 3)

		switch blockType {
		case 0:
			if cpos+blockSize > bodyEnd || opos+blockSize > expectedSize {
				return false
			}
			copy(w.outputBuf[opos:opos+blockSize], w.compressedBuf[cpos:cpos+blockSize])
			cpos += blockSize
			opos += blockSize
		case 1:
			if cpos+1 > bodyEnd || opos+blockSize > expectedSize {
				return false
			}
			val := w.compressedBuf[cpos]
			cpos++
			for i := 0; i < blockSize; i++ {
				w.outputBuf[opos+i] = val
			}
			opos += blockSize
		case 2:
			if blockSize < 8 || cpos+blockSize > bodyEnd {
				return false
			}
			blockEnd := cpos + blockSize
			litLen := int(readU32LE(w.compressedBuf[:], cpos))
			cpos += 4
			seqCount := int(readU32LE(w.compressedBuf[:], cpos))
			cpos += 4
			litStart := cpos
			if litStart+litLen > blockEnd {
				return false
			}
			litPos := 0
			seqPos := litStart + litLen
			rep0 := 1
			rep1 := 4
			blockOutStart := opos

			for s := 0; s < seqCount; s++ {
				if seqPos >= blockEnd {
					return false
				}
				tag := w.compressedBuf[seqPos]
				seqPos++
				ll := int((tag >> 5) & 7)
				mlCode := int((tag >> 2) & 7)
				ofMode := int(tag & 3)

				if ll == 7 {
					var extra uint32
					var shift uint
					for {
						if seqPos >= blockEnd {
							return false
						}
						b := w.compressedBuf[seqPos]
						seqPos++
						extra |= uint32(b&0x7F) << shift
						if b&0x80 == 0 {
							break
						}
						shift += 7
					}
					ll = 7 + int(extra)
				}

				ml := mlCode + 4
				if mlCode == 7 {
					var extra uint32
					var shift uint
					for {
						if seqPos >= blockEnd {
							return false
						}
						b := w.compressedBuf[seqPos]
						seqPos++
						extra |= uint32(b&0x7F) << shift
						if b&0x80 == 0 {
							break
						}
						shift += 7
					}
					ml = 11 + int(extra)
				}

				var offset int
				switch ofMode {
				case 0:
					offset = rep0
				case 1:
					offset = rep1
					rep1 = rep0
					rep0 = offset
				case 2:
					if seqPos >= blockEnd {
						return false
					}
					offset = int(w.compressedBuf[seqPos])
					seqPos++
					rep1 = rep0
					rep0 = offset
				default:
					if seqPos+2 > blockEnd {
						return false
					}
					offset = int(w.compressedBuf[seqPos]) | (int(w.compressedBuf[seqPos+1]) << 8)
					seqPos += 2
					rep1 = rep0
					rep0 = offset
				}

				if litPos+ll > litLen || opos+ll+ml > expectedSize {
					return false
				}
				copy(w.outputBuf[opos:opos+ll], w.compressedBuf[litStart+litPos:litStart+litPos+ll])
				litPos += ll
				opos += ll

				if offset == 0 || offset > opos-blockOutStart {
					return false
				}
				matchSrc := opos - offset
				for k := 0; k < ml; k++ {
					w.outputBuf[opos+k] = w.outputBuf[matchSrc+k]
				}
				opos += ml
			}

			remLit := litLen - litPos
			if opos+remLit > expectedSize {
				return false
			}
			copy(w.outputBuf[opos:opos+remLit], w.compressedBuf[litStart+litPos:litStart+litPos+remLit])
			opos += remLit

			if seqPos != blockEnd {
				return false
			}
			cpos = blockEnd
		default:
			return false
		}
	}

	if opos != expectedSize || cpos != bodyEnd {
		return false
	}
	storedXxh := readU32LE(w.compressedBuf[:], bodyEnd)
	calcXxh := xxhash32(w.outputBuf[:opos])
	if calcXxh != storedXxh {
		return false
	}

	w.restoredLen = opos
	return true
}

// stageZstdRoundtrip copies the input into Go memory and remembers its
// length. The harness calls it once, before timing, the way it writes the
// input into a linear-memory module.
func stageZstdRoundtrip(inputJs js.Value, inputLen int) {
	zstdInputLen = inputLen
	if inputLen > 0 && inputLen <= maxInput {
		js.CopyBytesToGo(zws.inputBuf[:inputLen], asUint8Array(inputJs))
	}
}

// zstdRoundtripStaged is the timed entry point: the kernel on the staged
// input. It is a Wasm export, which the page calls directly, like a C
// export. A function published through js.FuncOf is dispatched through
// wasm_exec.js and the Go scheduler on every call; only the entry points
// that run once go that way. The kernel does not modify its input, so
// nothing is restored.
//
//go:wasmexport zstd_roundtrip_staged
func zstdRoundtripStaged() uint32 {
	return zws.roundtrip(zstdInputLen)
}

// roundtrip is the kernel, a mirror of zstd_roundtrip in zstd_roundtrip.c:
// it takes the length of the input that is in the workspace's inputBuf.
func (w *zstdWorkspace) roundtrip(inputLen int) uint32 {
	if inputLen < 0 || inputLen > maxInput {
		return 0
	}
	src := w.inputBuf[:inputLen]

	compLen := w.compressFrame(src)
	w.restoredLen = 0
	if !w.decompressFrame(compLen) {
		return 0
	}
	if w.restoredLen != inputLen {
		return 0
	}

	for i := 0; i < inputLen; i++ {
		if w.outputBuf[i] != src[i] {
			return 0
		}
	}

	compHash := fnv1a32(w.compressedBuf[:compLen])
	restHash := fnv1a32(w.outputBuf[:w.restoredLen])
	return compHash ^ restHash
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	// zstd_roundtrip stages and runs in one call, for callers that pass the
	// input along. Nothing times it.
	zstdFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageZstdRoundtrip(args[0], args[1].Int())
		return zstdRoundtripStaged()
	})
	stageZstdFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageZstdRoundtrip(args[0], args[1].Int())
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
	obj.Set("zstd_roundtrip", zstdFn)
	obj.Set("stage_zstd_roundtrip", stageZstdFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	zstdFn.Release()
	stageZstdFn.Release()
	disposeFn.Release()
}
