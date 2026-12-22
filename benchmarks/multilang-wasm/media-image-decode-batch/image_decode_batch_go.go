// media-image-decode-batch Go / Wasm (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of image_decode_batch.c and image_decode_batch.dart.
//
// Decodes the packed batch of 25 binary images (PNG with CRC-32 + DEFLATE +
// Adler-32 + 5 scanline filters, QOI with 64-entry index, and JBLK 8x8 DPCM +
// ZigZag RLE + Q12 separable 2D IDCT + BT.601 YCbCr-to-RGBA) and returns the
// FNV-1a checksum over all decoded RGBA bytes.

package main

import (
	"sync"
	"syscall/js"
)

const (
	batchMagic      = uint32(0x31474d49)
	formatPng       = uint32(1)
	formatQoi       = uint32(2)
	formatJblk      = uint32(3)
	maxInputBytes   = 2097152
	maxIdatBytes    = 73728
	maxInflateBytes = 73728
	maxRgbaBytes    = 65536
)

var crc32Table = [256]uint32{
	0x00000000, 0x77073096, 0xee0e612c, 0x990951ba, 0x076dc419, 0x706af48f, 0xe963a535, 0x9e6495a3,
	0x0edb8832, 0x79dcb8a4, 0xe0d5e91e, 0x97d2d988, 0x09b64c2b, 0x7eb17cbd, 0xe7b82d07, 0x90bf1d91,
	0x1db71064, 0x6ab020f2, 0xf3b97148, 0x84be41de, 0x1adad47d, 0x6ddde4eb, 0xf4d4b551, 0x83d385c7,
	0x136c9856, 0x646ba8c0, 0xfd62f97a, 0x8a65c9ec, 0x14015c4f, 0x63066cd9, 0xfa0f3d63, 0x8d080df5,
	0x3b6e20c8, 0x4c69105e, 0xd56041e4, 0xa2677172, 0x3c03e4d1, 0x4b04d447, 0xd20d85fd, 0xa50ab56b,
	0x35b5a8fa, 0x42b2986c, 0xdbbbc9d6, 0xacbcf940, 0x32d86ce3, 0x45df5c75, 0xdcd60dcf, 0xabd13d59,
	0x26d930ac, 0x51de003a, 0xc8d75180, 0xbfd06116, 0x21b4f4b5, 0x56b3c423, 0xcfba9599, 0xb8bda50f,
	0x2802b89e, 0x5f058808, 0xc60cd9b2, 0xb10be924, 0x2f6f7c87, 0x58684c11, 0xc1611dab, 0xb6662d3d,
	0x76dc4190, 0x01db7106, 0x98d220bc, 0xefd5102a, 0x71b18589, 0x06b6b51f, 0x9fbfe4a5, 0xe8b8d433,
	0x7807c9a2, 0x0f00f934, 0x9609a88e, 0xe10e9818, 0x7f6a0dbb, 0x086d3d2d, 0x91646c97, 0xe6635c01,
	0x6b6b51f4, 0x1c6c6162, 0x856530d8, 0xf262004e, 0x6c0695ed, 0x1b01a57b, 0x8208f4c1, 0xf50fc457,
	0x65b0d9c6, 0x12b7e950, 0x8bbeb8ea, 0xfcb9887c, 0x62dd1ddf, 0x15da2d49, 0x8cd37cf3, 0xfbd44c65,
	0x4db26158, 0x3ab551ce, 0xa3bc0074, 0xd4bb30e2, 0x4adfa541, 0x3dd895d7, 0xa4d1c46d, 0xd3d6f4fb,
	0x4369e96a, 0x346ed9fc, 0xad678846, 0xda60b8d0, 0x44042d73, 0x33031de5, 0xaa0a4c5f, 0xdd0d7cc9,
	0x5005713c, 0x270241aa, 0xbe0b1010, 0xc90c2086, 0x5768b525, 0x206f85b3, 0xb966d409, 0xce61e49f,
	0x5edef90e, 0x29d9c998, 0xb0d09822, 0xc7d7a8b4, 0x59b33d17, 0x2eb40d81, 0xb7bd5c3b, 0xc0ba6cad,
	0xedb88320, 0x9abfb3b6, 0x03b6e20c, 0x74b1d29a, 0xead54739, 0x9dd277af, 0x04db2615, 0x73dc1683,
	0xe3630b12, 0x94643b84, 0x0d6d6a3e, 0x7a6a5aa8, 0xe40ecf0b, 0x9309ff9d, 0x0a00ae27, 0x7d079eb1,
	0xf00f9344, 0x8708a3d2, 0x1e01f268, 0x6906c2fe, 0xf762575d, 0x806567cb, 0x196c3671, 0x6e6b06e7,
	0xfed41b76, 0x89d32be0, 0x10da7a5a, 0x67dd4acc, 0xf9b9df6f, 0x8ebeeff9, 0x17b7be43, 0x60b08ed5,
	0xd6d6a3e8, 0xa1d1937e, 0x38d8c2c4, 0x4fdff252, 0xd1bb67f1, 0xa6bc5767, 0x3fb506dd, 0x48b2364b,
	0xd80d2bda, 0xaf0a1b4c, 0x36034af6, 0x41047a60, 0xdf60efc3, 0xa867df55, 0x316e8eef, 0x4669be79,
	0xcb61b38c, 0xbc66831a, 0x256fd2a0, 0x5268e236, 0xcc0c7795, 0xbb0b4703, 0x220216b9, 0x5505262f,
	0xc5ba3bbe, 0xb2bd0b28, 0x2bb45a92, 0x5cb36a04, 0xc2d7ffa7, 0xb5d0cf31, 0x2cd99e8b, 0x5bdeae1d,
	0x9b64c2b0, 0xec63f226, 0x756aa39c, 0x026d930a, 0x9c0906a9, 0xeb0e363f, 0x72076785, 0x05005713,
	0x95bf4a82, 0xe2b87a14, 0x7bb12bae, 0x0cb61b38, 0x92d28e9b, 0xe5d5be0d, 0x7cdcefb7, 0x0bdbdf21,
	0x86d3d2d4, 0xf1d4e242, 0x68ddb3f8, 0x1fda836e, 0x81be16cd, 0xf6b9265b, 0x6fb077e1, 0x18b74777,
	0x88085ae6, 0xff0f6a70, 0x66063bca, 0x11010b5c, 0x8f659eff, 0xf862ae69, 0x616bffd3, 0x166ccf45,
	0xa00ae278, 0xd70dd2ee, 0x4e048354, 0x3903b3c2, 0xa7672661, 0xd06016f7, 0x4969474d, 0x3e6e77db,
	0xaed16a4a, 0xd9d65adc, 0x40df0b66, 0x37d83bf0, 0xa9bcae53, 0xdebb9ec5, 0x47b2cf7f, 0x30b5ffe9,
	0xbdbdf21c, 0xcabac28a, 0x53b39330, 0x24b4a3a6, 0xbad03605, 0xcdd70693, 0x54de5729, 0x23d967bf,
	0xb3667a2e, 0xc4614ab8, 0x5d681b02, 0x2a6f2b94, 0xb40bbe37, 0xc30c8ea1, 0x5a05df1b, 0x2d02ef8d,
}

var lenBaseTable = [29]uint16{
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
	35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
}

var lenExtraTable = [29]uint8{
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
	3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
}

var distBaseTable = [30]uint16{
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
	257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289,
	16385, 24577,
}

var distExtraTable = [30]uint8{
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
	7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
}

var zigzagTable = [64]uint8{
	0, 1, 8, 16, 9, 2, 3, 10,
	17, 24, 32, 25, 18, 11, 4, 5,
	12, 19, 26, 33, 40, 48, 41, 34,
	27, 20, 13, 6, 7, 14, 21, 28,
	35, 42, 49, 56, 57, 50, 43, 36,
	29, 22, 15, 23, 30, 37, 44, 51,
	58, 59, 52, 45, 38, 31, 39, 46,
	53, 60, 61, 54, 47, 55, 62, 63,
}

var cosQ12Table = [64]int32{
	1448, 1448, 1448, 1448, 1448, 1448, 1448, 1448,
	2009, 1703, 1138, 400, -400, -1138, -1703, -2009,
	1892, 784, -784, -1892, -1892, -784, 784, 1892,
	1703, -400, -2009, -1138, 1138, 2009, 400, -1703,
	1448, -1448, -1448, 1448, 1448, -1448, -1448, 1448,
	1138, -2009, 400, 1703, -1703, -400, 2009, -1138,
	784, -1892, 1892, -784, -784, 1892, -1892, 784,
	400, -1138, 1703, -2009, 2009, -1703, 1138, -400,
}

type imageDecodeBatchState struct {
	idatBuf    [maxIdatBytes]byte
	inflateBuf [maxInflateBytes]byte
	rgbaBuf    [maxRgbaBytes]byte

	idxR [64]byte
	idxG [64]byte
	idxB [64]byte
	idxA [64]byte

	idctTmp [64]int32
	block   [64]int32
	prevDc  [3]int32
	planeY  [64]byte
	planeCb [64]byte
	planeCr [64]byte

	bitPos uint32
	bitBuf uint32
	bitCnt uint32
}

var (
	// The buffers the decoders work on, as the statics of
	// image_decode_batch.c.
	decoder imageDecodeBatchState

	// The staged batch, and the length the caller gave for it.
	imageInput    []byte
	imageInputLen int
)

func readU32Be(buf []byte, off uint32) uint32 {
	return (uint32(buf[off]) << 24) |
		(uint32(buf[off+1]) << 16) |
		(uint32(buf[off+2]) << 8) |
		uint32(buf[off+3])
}

func readU32Le(buf []byte, off uint32) uint32 {
	return uint32(buf[off]) |
		(uint32(buf[off+1]) << 8) |
		(uint32(buf[off+2]) << 16) |
		(uint32(buf[off+3]) << 24)
}

func calcCrc32(buf []byte, start, length uint32) uint32 {
	crc := uint32(0xffffffff)
	end := start + length
	for i := start; i < end; i++ {
		crc = crc32Table[(crc^uint32(buf[i]))&0xff] ^ (crc >> 8)
	}
	return crc ^ 0xffffffff
}

func calcAdler32(buf []byte, length uint32) uint32 {
	s1 := uint32(1)
	s2 := uint32(0)
	i := uint32(0)
	for i < length {
		chunkEnd := i + 5552
		if chunkEnd > length {
			chunkEnd = length
		}
		for i < chunkEnd {
			s1 += uint32(buf[i])
			s2 += s1
			i++
		}
		s1 %= 65521
		s2 %= 65521
	}
	return (s2 << 16) | s1
}

func paethPredictor(a, b, c int32) byte {
	p := a + b - c
	pa := p - a
	if pa < 0 {
		pa = -pa
	}
	pb := p - b
	if pb < 0 {
		pb = -pb
	}
	pc := p - c
	if pc < 0 {
		pc = -pc
	}
	if pa <= pb && pa <= pc {
		return byte(a)
	}
	if pb <= pc {
		return byte(b)
	}
	return byte(c)
}

func clamp255(v int32) byte {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return byte(v)
}

func (s *imageDecodeBatchState) readBits(n uint32) uint32 {
	for s.bitCnt < n {
		s.bitBuf |= uint32(s.idatBuf[s.bitPos]) << s.bitCnt
		s.bitPos++
		s.bitCnt += 8
	}
	val := s.bitBuf & ((uint32(1) << n) - 1)
	s.bitBuf >>= n
	s.bitCnt -= n
	return val
}

func (s *imageDecodeBatchState) readBit() uint32 {
	if s.bitCnt == 0 {
		s.bitBuf = uint32(s.idatBuf[s.bitPos])
		s.bitPos++
		s.bitCnt = 8
	}
	b := s.bitBuf & 1
	s.bitBuf >>= 1
	s.bitCnt--
	return b
}

func (s *imageDecodeBatchState) decodePng(src []byte, baseOff, byteLen, expectedW, expectedH uint32) int32 {
	if byteLen < 33 {
		return -1
	}
	if src[baseOff] != 137 || src[baseOff+1] != 80 || src[baseOff+2] != 78 ||
		src[baseOff+3] != 71 || src[baseOff+4] != 13 || src[baseOff+5] != 10 ||
		src[baseOff+6] != 26 || src[baseOff+7] != 10 {
		return -2
	}

	cursor := baseOff + 8
	end := baseOff + byteLen
	idatLen := uint32(0)
	width := uint32(0)
	height := uint32(0)
	seenIhdr := false
	seenIend := false

	for cursor+12 <= end {
		chunkLen := readU32Be(src, cursor)
		chunkType := readU32Be(src, cursor+4)
		dataOff := cursor + 8
		if chunkLen > end-dataOff || dataOff+chunkLen+4 > end {
			return -3
		}

		expectedCrc := readU32Be(src, dataOff+chunkLen)
		actualCrc := calcCrc32(src, cursor+4, 4+chunkLen)
		if actualCrc != expectedCrc {
			return -4
		}

		if chunkType == 0x49484452 {
			if chunkLen != 13 {
				return -5
			}
			width = readU32Be(src, dataOff)
			height = readU32Be(src, dataOff+4)
			if width != expectedW || height != expectedH ||
				src[dataOff+8] != 8 || src[dataOff+9] != 6 {
				return -6
			}
			seenIhdr = true
		} else if chunkType == 0x49444154 {
			if idatLen+chunkLen > maxIdatBytes {
				return -7
			}
			copy(s.idatBuf[idatLen:idatLen+chunkLen], src[dataOff:dataOff+chunkLen])
			idatLen += chunkLen
		} else if chunkType == 0x49454e44 {
			seenIend = true
			break
		}
		cursor = dataOff + chunkLen + 4
	}

	if !seenIhdr || !seenIend || idatLen < 6 {
		return -8
	}

	cmf := uint32(s.idatBuf[0])
	flg := uint32(s.idatBuf[1])
	if (cmf&0x0f) != 8 || ((cmf*256+flg)%31) != 0 {
		return -9
	}

	s.bitPos = 2
	zEnd := idatLen - 4
	s.bitBuf = 0
	s.bitCnt = 0
	outPos := uint32(0)
	expectedRaw := height * (1 + width*4)
	inflate := s.inflateBuf[:]

	bfinal := uint32(0)
	for bfinal == 0 {
		bfinal = s.readBits(1)
		btype := s.readBits(2)
		if btype == 0 {
			s.bitPos -= s.bitCnt >> 3
			s.bitBuf = 0
			s.bitCnt = 0
			if s.bitPos+4 > zEnd {
				return -10
			}
			length := uint32(s.idatBuf[s.bitPos]) | (uint32(s.idatBuf[s.bitPos+1]) << 8)
			nlen := uint32(s.idatBuf[s.bitPos+2]) | (uint32(s.idatBuf[s.bitPos+3]) << 8)
			s.bitPos += 4
			if ((length ^ nlen) & 0xffff) != 0xffff {
				return -11
			}
			if s.bitPos+length > zEnd || outPos+length > maxInflateBytes {
				return -12
			}
			for k := uint32(0); k < length; k++ {
				inflate[outPos] = s.idatBuf[s.bitPos]
				outPos++
				s.bitPos++
			}
		} else if btype == 1 {
			for {
				v := uint32(0)
				for b := 0; b < 7; b++ {
					v = (v << 1) | s.readBit()
				}
				var sym uint32
				if v <= 23 {
					sym = 256 + v
				} else {
					v = (v << 1) | s.readBit()
					if v <= 191 {
						sym = v - 48
					} else if v <= 199 {
						sym = 280 + (v - 192)
					} else {
						v = (v << 1) | s.readBit()
						sym = 144 + (v - 400)
					}
				}
				if sym < 256 {
					inflate[outPos] = byte(sym)
					outPos++
				} else if sym == 256 {
					break
				} else {
					lc := sym - 257
					length := uint32(lenBaseTable[lc])
					lex := uint32(lenExtraTable[lc])
					if lex > 0 {
						length += s.readBits(lex)
					}
					dc := uint32(0)
					for b := 0; b < 5; b++ {
						dc = (dc << 1) | s.readBit()
					}
					dist := uint32(distBaseTable[dc])
					dex := uint32(distExtraTable[dc])
					if dex > 0 {
						dist += s.readBits(dex)
					}
					for k := uint32(0); k < length; k++ {
						inflate[outPos] = inflate[outPos-dist]
						outPos++
					}
				}
			}
		} else {
			return -13
		}
	}

	if outPos != expectedRaw {
		return -14
	}
	expectedAdler := readU32Be(s.idatBuf[:], idatLen-4)
	if calcAdler32(inflate, outPos) != expectedAdler {
		return -15
	}

	outRgba := s.rgbaBuf[:]
	stride := width * 4
	for y := uint32(0); y < height; y++ {
		rawRow := y * (1 + stride)
		filterType := inflate[rawRow]
		outRow := y * stride
		prevRow := (y - 1) * stride

		if filterType == 0 {
			for x := uint32(0); x < stride; x++ {
				outRgba[outRow+x] = inflate[rawRow+1+x]
			}
		} else if filterType == 1 {
			for x := uint32(0); x < stride; x++ {
				var a byte
				if x >= 4 {
					a = outRgba[outRow+x-4]
				}
				outRgba[outRow+x] = inflate[rawRow+1+x] + a
			}
		} else if filterType == 2 {
			for x := uint32(0); x < stride; x++ {
				var b byte
				if y > 0 {
					b = outRgba[prevRow+x]
				}
				outRgba[outRow+x] = inflate[rawRow+1+x] + b
			}
		} else if filterType == 3 {
			for x := uint32(0); x < stride; x++ {
				var a, b uint32
				if x >= 4 {
					a = uint32(outRgba[outRow+x-4])
				}
				if y > 0 {
					b = uint32(outRgba[prevRow+x])
				}
				outRgba[outRow+x] = inflate[rawRow+1+x] + byte((a+b)>>1)
			}
		} else if filterType == 4 {
			for x := uint32(0); x < stride; x++ {
				var a, b, c int32
				if x >= 4 {
					a = int32(outRgba[outRow+x-4])
				}
				if y > 0 {
					b = int32(outRgba[prevRow+x])
				}
				if x >= 4 && y > 0 {
					c = int32(outRgba[prevRow+x-4])
				}
				outRgba[outRow+x] = inflate[rawRow+1+x] + paethPredictor(a, b, c)
			}
		} else {
			return -16
		}
	}
	return 0
}

func (s *imageDecodeBatchState) decodeQoi(src []byte, baseOff, byteLen, expectedW, expectedH uint32) int32 {
	if byteLen < 22 {
		return -1
	}
	if src[baseOff] != 0x71 || src[baseOff+1] != 0x6f ||
		src[baseOff+2] != 0x69 || src[baseOff+3] != 0x66 {
		return -2
	}
	width := readU32Be(src, baseOff+4)
	height := readU32Be(src, baseOff+8)
	if width != expectedW || height != expectedH {
		return -3
	}

	clear(s.idxR[:])
	clear(s.idxG[:])
	clear(s.idxB[:])
	clear(s.idxA[:])

	var r, g, b byte
	a := byte(255)
	run := uint32(0)
	p := baseOff + 14
	end := baseOff + byteLen - 8
	pixelCount := width * height
	outRgba := s.rgbaBuf[:]

	for i := uint32(0); i < pixelCount; i++ {
		if run > 0 {
			run--
		} else if p < end {
			b1 := src[p]
			p++
			if b1 == 0xfe {
				r = src[p]
				g = src[p+1]
				b = src[p+2]
				p += 3
			} else if b1 == 0xff {
				r = src[p]
				g = src[p+1]
				b = src[p+2]
				a = src[p+3]
				p += 4
			} else {
				tag := b1 & 0xc0
				if tag == 0x00 {
					r = s.idxR[b1]
					g = s.idxG[b1]
					b = s.idxB[b1]
					a = s.idxA[b1]
				} else if tag == 0x40 {
					r = byte(int32(r) + int32((b1>>4)&3) - 2)
					g = byte(int32(g) + int32((b1>>2)&3) - 2)
					b = byte(int32(b) + int32(b1&3) - 2)
				} else if tag == 0x80 {
					b2 := src[p]
					p++
					vg := int32(b1&0x3f) - 32
					r = byte(int32(r) + vg - 8 + int32((b2>>4)&0x0f))
					g = byte(int32(g) + vg)
					b = byte(int32(b) + vg - 8 + int32(b2&0x0f))
				} else {
					run = uint32(b1 & 0x3f)
				}
			}
			idx := (uint32(r)*3 + uint32(g)*5 + uint32(b)*7 + uint32(a)*11) & 63
			s.idxR[idx] = r
			s.idxG[idx] = g
			s.idxB[idx] = b
			s.idxA[idx] = a
		}
		off := i * 4
		outRgba[off] = r
		outRgba[off+1] = g
		outRgba[off+2] = b
		outRgba[off+3] = a
	}
	return 0
}

func (s *imageDecodeBatchState) idct8x8ToPlane(block []int32, outPlane []byte) {
	tmp := s.idctTmp[:]
	for y := 0; y < 8; y++ {
		rOff := y * 8
		for x := 0; x < 8; x++ {
			sum := int32(0)
			for u := 0; u < 8; u++ {
				sum += block[rOff+u] * cosQ12Table[u*8+x]
			}
			tmp[rOff+x] = (sum + 2048) >> 12
		}
	}
	for x := 0; x < 8; x++ {
		for y := 0; y < 8; y++ {
			sum := int32(0)
			for v := 0; v < 8; v++ {
				sum += tmp[v*8+x] * cosQ12Table[v*8+y]
			}
			val := ((sum + 2048) >> 12) + 128
			outPlane[y*8+x] = clamp255(val)
		}
	}
}

func (s *imageDecodeBatchState) decodeJblk(src []byte, baseOff, byteLen, expectedW, expectedH uint32) int32 {
	if byteLen < 136 {
		return -1
	}
	if src[baseOff] != 0x4a || src[baseOff+1] != 0x42 ||
		src[baseOff+2] != 0x4c || src[baseOff+3] != 0x4b {
		return -2
	}
	width := uint32(src[baseOff+4]) | (uint32(src[baseOff+5]) << 8)
	height := uint32(src[baseOff+6]) | (uint32(src[baseOff+7]) << 8)
	if width != expectedW || height != expectedH {
		return -3
	}

	qtYOff := baseOff + 8
	qtCOff := baseOff + 72
	pos := baseOff + 136
	end := baseOff + byteLen
	bw := width >> 3
	bh := height >> 3

	s.prevDc[0] = 0
	s.prevDc[1] = 0
	s.prevDc[2] = 0

	block := s.block[:]
	planeY := s.planeY[:]
	planeCb := s.planeCb[:]
	planeCr := s.planeCr[:]
	outRgba := s.rgbaBuf[:]

	for by := uint32(0); by < bh; by++ {
		for bx := uint32(0); bx < bw; bx++ {
			for p := 0; p < 3; p++ {
				clear(block)
				if pos+2 > end {
					return -4
				}
				dcRaw := uint16(src[pos]) | (uint16(src[pos+1]) << 8)
				dcDelta := int32(int16(dcRaw))
				pos += 2

				s.prevDc[p] += dcDelta
				qtOff := qtCOff
				if p == 0 {
					qtOff = qtYOff
				}
				block[0] = s.prevDc[p] * int32(src[qtOff])

				k := uint32(1)
				for k < 64 {
					if pos >= end {
						return -5
					}
					tag := src[pos]
					pos++
					if tag == 0x00 {
						break
					}
					if tag == 0xf0 {
						k += 16
						continue
					}
					run := uint32((tag >> 4) & 0x0f)
					vlen := uint32(tag & 0x0f)
					k += run
					if k >= 64 {
						return -6
					}
					var coeff int32
					if vlen == 1 {
						coeff = int32(int8(src[pos]))
						pos++
					} else {
						raw := uint16(src[pos]) | (uint16(src[pos+1]) << 8)
						coeff = int32(int16(raw))
						pos += 2
					}
					idx := uint32(zigzagTable[k])
					block[idx] = coeff * int32(src[qtOff+idx])
					k++
				}

				if p == 0 {
					s.idct8x8ToPlane(block, planeY)
				} else if p == 1 {
					s.idct8x8ToPlane(block, planeCb)
				} else {
					s.idct8x8ToPlane(block, planeCr)
				}
			}

			for y := uint32(0); y < 8; y++ {
				dstRow := ((by*8+y)*width + bx*8) * 4
				pRow := y * 8
				for x := uint32(0); x < 8; x++ {
					yv := int32(planeY[pRow+x])
					cb := int32(planeCb[pRow+x]) - 128
					cr := int32(planeCr[pRow+x]) - 128
					r := yv + ((1436*cr + 512) >> 10)
					g := yv - ((352*cb + 731*cr + 512) >> 10)
					b := yv + ((1815*cb + 512) >> 10)
					o := dstRow + x*4
					outRgba[o] = clamp255(r)
					outRgba[o+1] = clamp255(g)
					outRgba[o+2] = clamp255(b)
					outRgba[o+3] = 255
				}
			}
		}
	}
	return 0
}

// stageImageDecodeBatch copies the batch into Go memory and remembers its
// length. The harness calls it once, before timing, the way it writes the
// batch into a linear-memory module. A length the input buffer of
// image_decode_batch.c could not hold is remembered but stages no bytes; the
// kernel rejects that length.
func stageImageDecodeBatch(inputJs js.Value, inputLen int) {
	n := inputLen
	if n < 0 || n > maxInputBytes {
		n = 0
	}
	if cap(imageInput) < n {
		imageInput = make([]byte, n)
	}
	imageInput = imageInput[:n]
	js.CopyBytesToGo(imageInput, inputJs)
	imageInputLen = inputLen
}

// imageDecodeBatchStaged is the timed entry point: the kernel on the staged
// batch. It is a Wasm export, which the page calls directly, like a C export.
// A function published through js.FuncOf is dispatched through wasm_exec.js
// and the Go scheduler on every call; only the entry points that run once go
// that way. The kernel does not modify its input, so nothing is restored.
//
//go:wasmexport image_decode_batch_staged
func imageDecodeBatchStaged() uint32 {
	return decoder.imageDecodeBatch(imageInput, imageInputLen)
}

// imageDecodeBatch is the kernel, a mirror of image_decode_batch.c: input is
// that file's INPUT_BUF.
func (s *imageDecodeBatchState) imageDecodeBatch(input []byte, inputLen int) uint32 {
	if inputLen < 8 || inputLen > maxInputBytes {
		return 0
	}
	src := input[:inputLen]
	inLen := uint32(inputLen)

	if readU32Le(src, 0) != batchMagic {
		return 0
	}
	count := readU32Le(src, 4)
	if count > (inLen-8)/20 {
		return 0
	}

	rgbaHash := uint32(0x811c9dc5)
	rgba := s.rgbaBuf[:]

	for i := uint32(0); i < count; i++ {
		base := 8 + i*20
		formatId := readU32Le(src, base)
		offset := readU32Le(src, base+4)
		byteLen := readU32Le(src, base+8)
		width := readU32Le(src, base+12)
		height := readU32Le(src, base+16)

		if offset > inLen || byteLen > inLen-offset {
			return 0
		}
		rgbaBytes := width * height * 4
		if rgbaBytes > maxRgbaBytes {
			return 0
		}

		status := int32(-1)
		if formatId == formatPng {
			status = s.decodePng(src, offset, byteLen, width, height)
		} else if formatId == formatQoi {
			status = s.decodeQoi(src, offset, byteLen, width, height)
		} else if formatId == formatJblk {
			status = s.decodeJblk(src, offset, byteLen, width, height)
		}
		if status != 0 {
			return 0
		}

		for k := uint32(0); k < rgbaBytes; k++ {
			rgbaHash = (rgbaHash ^ uint32(rgba[k])) * 0x01000193
		}
	}

	return rgbaHash
}

func main() {
	done := make(chan struct{})
	var disposeOnce sync.Once

	// image_decode_batch stages and runs in one call, for callers that pass
	// the batch along. Nothing times it.
	decodeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageImageDecodeBatch(args[0], args[1].Int())
		return imageDecodeBatchStaged()
	})
	stageDecodeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageImageDecodeBatch(args[0], args[1].Int())
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("image_decode_batch", decodeFn)
	obj.Set("stage_image_decode_batch", stageDecodeFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	decodeFn.Release()
	stageDecodeFn.Release()
	disposeFn.Release()
}
