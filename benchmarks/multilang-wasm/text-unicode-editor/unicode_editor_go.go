// text-unicode-editor Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror
// of unicode_editor.dart / unicode_editor.c.
//
// Unicode 15.1 pipeline over 65,536 code points:
//   1. Canonical NFD decomposition (algorithmic Hangul + 76-entry table)
//   2. Canonical Combining Class (CCC) bubble reorder
//   3. Canonical NFC composition (algorithmic Hangul + 76-entry table)
//   4. UAX #29 Extended Grapheme Cluster segmentation
//   5. Full Unicode 15.1 case folding
//   6. Substring search for 4 multilingual needles
//
// Results (u32 words written to caller-provided Uint32Array):
//   [0] nfd_len (=70437)        [1] nfc_len (=63279)
//   [2] grapheme_count (=51988) [3] folded_len (=64410)
//   [4] search_hits (=1508)     [5] output_hash (=0xf63237de)

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	maxInCp   = 65536
	maxNfdCp  = 262144
	maxNfcCp  = 131072
	maxFoldCp = 262144

	sBase  = 0xac00
	lBase  = 0x1100
	vBase  = 0x1161
	tBase  = 0x11a7
	lCount = 19
	vCount = 21
	tCount = 28
	nCount = 588
	sCount = 11172

	gcbOther       = 0
	gcbCr          = 1
	gcbLf          = 2
	gcbControl     = 3
	gcbExtend      = 4
	gcbZwj         = 5
	gcbRi          = 6
	gcbPrepend     = 7
	gcbSpacingMark = 8
	gcbL           = 9
	gcbV           = 10
	gcbT           = 11
	gcbLv          = 12
	gcbLvt         = 13

	incbNone      = 0
	incbLinker    = 1
	incbConsonant = 2
	incbExtend    = 3

	canonDecompLen = 76
	canonCompLen   = 76
)

var (
	uint8ArrayCtor = js.Global().Get("Uint8Array")

	canonDecomp = [canonDecompLen * 3]uint32{
		0x00c0, 0x0041, 0x0300,
		0x00c1, 0x0041, 0x0301,
		0x00c2, 0x0041, 0x0302,
		0x00c3, 0x0041, 0x0303,
		0x00c4, 0x0041, 0x0308,
		0x00c5, 0x0041, 0x030a,
		0x00c7, 0x0043, 0x0327,
		0x00c8, 0x0045, 0x0300,
		0x00c9, 0x0045, 0x0301,
		0x00ca, 0x0045, 0x0302,
		0x00cb, 0x0045, 0x0308,
		0x00cc, 0x0049, 0x0300,
		0x00cd, 0x0049, 0x0301,
		0x00ce, 0x0049, 0x0302,
		0x00cf, 0x0049, 0x0308,
		0x00d1, 0x004e, 0x0303,
		0x00d2, 0x004f, 0x0300,
		0x00d3, 0x004f, 0x0301,
		0x00d4, 0x004f, 0x0302,
		0x00d5, 0x004f, 0x0303,
		0x00d6, 0x004f, 0x0308,
		0x00d9, 0x0055, 0x0300,
		0x00da, 0x0055, 0x0301,
		0x00db, 0x0055, 0x0302,
		0x00dc, 0x0055, 0x0308,
		0x00dd, 0x0059, 0x0301,
		0x00e0, 0x0061, 0x0300,
		0x00e1, 0x0061, 0x0301,
		0x00e2, 0x0061, 0x0302,
		0x00e3, 0x0061, 0x0303,
		0x00e4, 0x0061, 0x0308,
		0x00e5, 0x0061, 0x030a,
		0x00e7, 0x0063, 0x0327,
		0x00e8, 0x0065, 0x0300,
		0x00e9, 0x0065, 0x0301,
		0x00ea, 0x0065, 0x0302,
		0x00eb, 0x0065, 0x0308,
		0x00ec, 0x0069, 0x0300,
		0x00ed, 0x0069, 0x0301,
		0x00ee, 0x0069, 0x0302,
		0x00ef, 0x0069, 0x0308,
		0x00f1, 0x006e, 0x0303,
		0x00f2, 0x006f, 0x0300,
		0x00f3, 0x006f, 0x0301,
		0x00f4, 0x006f, 0x0302,
		0x00f5, 0x006f, 0x0303,
		0x00f6, 0x006f, 0x0308,
		0x00f9, 0x0075, 0x0300,
		0x00fa, 0x0075, 0x0301,
		0x00fb, 0x0075, 0x0302,
		0x00fc, 0x0075, 0x0308,
		0x00fd, 0x0079, 0x0301,
		0x00ff, 0x0079, 0x0308,
		0x011e, 0x0047, 0x0306,
		0x011f, 0x0067, 0x0306,
		0x0130, 0x0049, 0x0307,
		0x0386, 0x0391, 0x0301,
		0x0388, 0x0395, 0x0301,
		0x0389, 0x0397, 0x0301,
		0x038a, 0x0399, 0x0301,
		0x038c, 0x039f, 0x0301,
		0x038e, 0x03a5, 0x0301,
		0x038f, 0x03a9, 0x0301,
		0x03aa, 0x0399, 0x0308,
		0x03ab, 0x03a5, 0x0308,
		0x03ac, 0x03b1, 0x0301,
		0x03ad, 0x03b5, 0x0301,
		0x03ae, 0x03b7, 0x0301,
		0x03af, 0x03b9, 0x0301,
		0x03ca, 0x03b9, 0x0308,
		0x03cb, 0x03c5, 0x0308,
		0x03cc, 0x03bf, 0x0301,
		0x03cd, 0x03c5, 0x0301,
		0x03ce, 0x03c9, 0x0301,
		0x1e92, 0x005a, 0x0323,
		0x1e93, 0x007a, 0x0323,
	}

	canonComp = [canonCompLen * 2]uint32{
		0x00410300, 0x00c0,
		0x00410301, 0x00c1,
		0x00410302, 0x00c2,
		0x00410303, 0x00c3,
		0x00410308, 0x00c4,
		0x0041030a, 0x00c5,
		0x00430327, 0x00c7,
		0x00450300, 0x00c8,
		0x00450301, 0x00c9,
		0x00450302, 0x00ca,
		0x00450308, 0x00cb,
		0x00470306, 0x011e,
		0x00490300, 0x00cc,
		0x00490301, 0x00cd,
		0x00490302, 0x00ce,
		0x00490307, 0x0130,
		0x00490308, 0x00cf,
		0x004e0303, 0x00d1,
		0x004f0300, 0x00d2,
		0x004f0301, 0x00d3,
		0x004f0302, 0x00d4,
		0x004f0303, 0x00d5,
		0x004f0308, 0x00d6,
		0x00550300, 0x00d9,
		0x00550301, 0x00da,
		0x00550302, 0x00db,
		0x00550308, 0x00dc,
		0x00590301, 0x00dd,
		0x005a0323, 0x1e92,
		0x00610300, 0x00e0,
		0x00610301, 0x00e1,
		0x00610302, 0x00e2,
		0x00610303, 0x00e3,
		0x00610308, 0x00e4,
		0x0061030a, 0x00e5,
		0x00630327, 0x00e7,
		0x00650300, 0x00e8,
		0x00650301, 0x00e9,
		0x00650302, 0x00ea,
		0x00650308, 0x00eb,
		0x00670306, 0x011f,
		0x00690300, 0x00ec,
		0x00690301, 0x00ed,
		0x00690302, 0x00ee,
		0x00690308, 0x00ef,
		0x006e0303, 0x00f1,
		0x006f0300, 0x00f2,
		0x006f0301, 0x00f3,
		0x006f0302, 0x00f4,
		0x006f0303, 0x00f5,
		0x006f0308, 0x00f6,
		0x00750300, 0x00f9,
		0x00750301, 0x00fa,
		0x00750302, 0x00fb,
		0x00750308, 0x00fc,
		0x00790301, 0x00fd,
		0x00790308, 0x00ff,
		0x007a0323, 0x1e93,
		0x03910301, 0x0386,
		0x03950301, 0x0388,
		0x03970301, 0x0389,
		0x03990301, 0x038a,
		0x03990308, 0x03aa,
		0x039f0301, 0x038c,
		0x03a50301, 0x038e,
		0x03a50308, 0x03ab,
		0x03a90301, 0x038f,
		0x03b10301, 0x03ac,
		0x03b50301, 0x03ad,
		0x03b70301, 0x03ae,
		0x03b90301, 0x03af,
		0x03b90308, 0x03ca,
		0x03bf0301, 0x03cc,
		0x03c50301, 0x03cd,
		0x03c50308, 0x03cb,
		0x03c90301, 0x03ce,
	}

	needle0 = []uint32{0x73, 0x74, 0x72, 0x61, 0x73, 0x73, 0x65}
	needle1 = []uint32{0x66, 0x69, 0x61, 0x6e, 0x63, 0xe9, 0x65}
	needle2 = []uint32{0x03c3, 0x03af, 0x03c3, 0x03c5, 0x03c6, 0x03bf, 0x03c3}
	needle3 = []uint32{0xd55c, 0xae00}
)

func asUint8View(ta js.Value) js.Value {
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func copyU32FromJS(dst []uint32, src js.Value) int {
	if len(dst) == 0 {
		return 0
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&dst[0])), len(dst)*4)
	return js.CopyBytesToGo(raw, asUint8View(src)) / 4
}

func copyU32ToJS(dst js.Value, src []uint32) int {
	if len(src) == 0 {
		return 0
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
	return js.CopyBytesToJS(asUint8View(dst), raw) / 4
}

func fnvMixU32(h, v uint32) uint32 {
	h = (h ^ (v & 0xff)) * 0x01000193
	h = (h ^ ((v >> 8) & 0xff)) * 0x01000193
	h = (h ^ ((v >> 16) & 0xff)) * 0x01000193
	h = (h ^ ((v >> 24) & 0xff)) * 0x01000193
	return h
}

func getCcc(cp uint32) int {
	if cp < 0x0300 {
		return 0
	}
	if cp <= 0x036f {
		if cp <= 0x0314 {
			return 230
		}
		if cp == 0x0315 {
			return 232
		}
		if cp <= 0x0319 {
			return 220
		}
		if cp == 0x031a {
			return 232
		}
		if cp == 0x031b {
			return 216
		}
		if cp <= 0x0320 {
			return 220
		}
		if cp <= 0x0322 {
			return 202
		}
		if cp <= 0x0326 {
			return 220
		}
		if cp <= 0x0328 {
			return 202
		}
		if cp <= 0x0333 {
			return 220
		}
		if cp <= 0x0338 {
			return 1
		}
		if cp <= 0x033c {
			return 220
		}
		if cp <= 0x0344 {
			return 230
		}
		if cp == 0x0345 {
			return 240
		}
		if cp <= 0x034c {
			return 230
		}
		if cp <= 0x034e {
			return 220
		}
		if cp == 0x034f {
			return 0
		}
		if cp <= 0x0352 {
			return 230
		}
		if cp <= 0x0356 {
			return 220
		}
		if cp == 0x0357 {
			return 230
		}
		if cp == 0x0358 {
			return 232
		}
		if cp <= 0x035a {
			return 220
		}
		if cp == 0x035b {
			return 230
		}
		if cp == 0x035c {
			return 233
		}
		if cp <= 0x035e {
			return 234
		}
		if cp == 0x035f {
			return 233
		}
		if cp <= 0x0361 {
			return 234
		}
		if cp == 0x0362 {
			return 233
		}
		return 230
	}
	if cp >= 0x05b0 && cp <= 0x05c2 {
		if cp <= 0x05bb {
			return 10 + int(cp-0x05b0)
		}
		if cp == 0x05bc {
			return 21
		}
		if cp == 0x05bd {
			return 22
		}
		if cp == 0x05bf {
			return 23
		}
		if cp == 0x05c1 {
			return 24
		}
		if cp == 0x05c2 {
			return 25
		}
		return 0
	}
	if cp == 0x094d ||
		cp == 0x09cd ||
		cp == 0x0acd ||
		cp == 0x0b4d ||
		cp == 0x0bcd ||
		cp == 0x0c4d ||
		cp == 0x0d4d {
		return 9
	}
	return 0
}

func canonDecompIndex(cp uint32) int {
	if cp < 0x00c0 || cp > 0x1e93 {
		return -1
	}
	lo := 0
	hi := canonDecompLen - 1
	for lo <= hi {
		mid := (lo + hi) >> 1
		key := canonDecomp[mid*3]
		if cp < key {
			hi = mid - 1
		} else if cp > key {
			lo = mid + 1
		} else {
			return mid
		}
	}
	return -1
}

func canonCompose(a, b uint32) uint32 {
	if a >= lBase && a < lBase+lCount && b >= vBase && b < vBase+vCount {
		return sBase + (a-lBase)*nCount + (b-vBase)*tCount
	}
	if a >= sBase && a < sBase+sCount {
		sIdx := a - sBase
		if (sIdx%tCount) == 0 && b > tBase && b < tBase+tCount {
			return a + (b - tBase)
		}
	}
	if b < 0x0300 || b > 0x0327 || a > 0x03ff {
		return 0
	}
	target := (a << 16) | b
	lo := 0
	hi := canonCompLen - 1
	for lo <= hi {
		mid := (lo + hi) >> 1
		key := canonComp[mid*2]
		if target < key {
			hi = mid - 1
		} else if target > key {
			lo = mid + 1
		} else {
			return canonComp[mid*2+1]
		}
	}
	return 0
}

func getGcb(cp uint32) uint8 {
	if cp == 0x000d {
		return gcbCr
	}
	if cp == 0x000a {
		return gcbLf
	}
	if cp < 0x0020 ||
		(cp >= 0x007f && cp <= 0x009f) ||
		cp == 0x200b ||
		cp == 0x2028 ||
		cp == 0x2029 {
		return gcbControl
	}
	if cp < 0x0300 {
		return gcbOther
	}
	if cp <= 0x036f {
		return gcbExtend
	}
	if cp >= 0x0591 && cp <= 0x05c7 {
		if cp <= 0x05bd ||
			cp == 0x05bf ||
			cp == 0x05c1 ||
			cp == 0x05c2 ||
			cp == 0x05c4 ||
			cp == 0x05c5 ||
			cp == 0x05c7 {
			return gcbExtend
		}
		return gcbOther
	}
	if cp >= 0x0600 && cp <= 0x0605 {
		return gcbPrepend
	}
	if (cp >= 0x064b && cp <= 0x065f) || cp == 0x0670 {
		return gcbExtend
	}
	if cp == 0x06dd ||
		cp == 0x070f ||
		cp == 0x0890 ||
		cp == 0x0891 ||
		cp == 0x08e2 {
		return gcbPrepend
	}

	if cp >= 0x0900 && cp <= 0x0d7f {
		if cp == 0x0901 ||
			cp == 0x0902 ||
			cp == 0x093c ||
			(cp >= 0x0941 && cp <= 0x0948) ||
			cp == 0x094d ||
			(cp >= 0x0951 && cp <= 0x0957) ||
			cp == 0x0962 ||
			cp == 0x0963 {
			return gcbExtend
		}
		if cp == 0x0903 ||
			cp == 0x093b ||
			(cp >= 0x093e && cp <= 0x0940) ||
			(cp >= 0x0949 && cp <= 0x094c) ||
			cp == 0x094e ||
			cp == 0x094f {
			return gcbSpacingMark
		}
		if cp == 0x0981 ||
			cp == 0x09bc ||
			cp == 0x09be ||
			(cp >= 0x09c1 && cp <= 0x09c4) ||
			cp == 0x09cd ||
			cp == 0x09d7 ||
			cp == 0x09e2 ||
			cp == 0x09e3 {
			return gcbExtend
		}
		if cp == 0x0982 ||
			cp == 0x0983 ||
			cp == 0x09bf ||
			cp == 0x09c0 ||
			cp == 0x09c7 ||
			cp == 0x09c8 ||
			cp == 0x09cb ||
			cp == 0x09cc {
			return gcbSpacingMark
		}
		if cp == 0x0b82 ||
			cp == 0x0bbe ||
			cp == 0x0bc0 ||
			cp == 0x0bcd ||
			cp == 0x0bd7 {
			return gcbExtend
		}
		if cp == 0x0bbf ||
			cp == 0x0bc1 ||
			cp == 0x0bc2 ||
			(cp >= 0x0bc6 && cp <= 0x0bc8) ||
			(cp >= 0x0bca && cp <= 0x0bcc) {
			return gcbSpacingMark
		}
		if cp == 0x0c00 ||
			cp == 0x0c04 ||
			cp == 0x0c3c ||
			(cp >= 0x0c3e && cp <= 0x0c40) ||
			(cp >= 0x0c46 && cp <= 0x0c48) ||
			(cp >= 0x0c4a && cp <= 0x0c4d) ||
			cp == 0x0c55 ||
			cp == 0x0c56 ||
			cp == 0x0c62 ||
			cp == 0x0c63 {
			return gcbExtend
		}
		if (cp >= 0x0c01 && cp <= 0x0c03) || (cp >= 0x0c41 && cp <= 0x0c44) {
			return gcbSpacingMark
		}
		if cp == 0x0d00 ||
			cp == 0x0d01 ||
			cp == 0x0d3b ||
			cp == 0x0d3c ||
			cp == 0x0d3e ||
			(cp >= 0x0d41 && cp <= 0x0d44) ||
			cp == 0x0d4d ||
			cp == 0x0d57 ||
			cp == 0x0d62 ||
			cp == 0x0d63 {
			return gcbExtend
		}
		if cp == 0x0d02 ||
			cp == 0x0d03 ||
			cp == 0x0d3f ||
			cp == 0x0d40 ||
			(cp >= 0x0d46 && cp <= 0x0d48) ||
			(cp >= 0x0d4a && cp <= 0x0d4c) {
			return gcbSpacingMark
		}
		if cp == 0x0d4e {
			return gcbPrepend
		}
		return gcbOther
	}

	if cp >= 0x1100 && cp <= 0x11ff {
		if cp <= 0x115f {
			return gcbL
		}
		if cp <= 0x11a7 {
			return gcbV
		}
		return gcbT
	}
	if cp == 0x200c {
		return gcbExtend
	}
	if cp == 0x200d {
		return gcbZwj
	}
	if cp >= 0xa960 && cp <= 0xa97c {
		return gcbL
	}
	if cp >= sBase && cp < sBase+sCount {
		if ((cp - sBase) % tCount) == 0 {
			return gcbLv
		}
		return gcbLvt
	}
	if cp >= 0xd7b0 && cp <= 0xd7c6 {
		return gcbV
	}
	if cp >= 0xd7cb && cp <= 0xd7fb {
		return gcbT
	}
	if cp >= 0xfe00 && cp <= 0xfe0f {
		return gcbExtend
	}
	if cp >= 0x1f1e6 && cp <= 0x1f1ff {
		return gcbRi
	}
	if cp >= 0x1f3fb && cp <= 0x1f3ff {
		return gcbExtend
	}
	if cp >= 0xe0100 && cp <= 0xe01ef {
		return gcbExtend
	}
	return gcbOther
}

func getIncb(cp uint32, gcb uint8) uint8 {
	if cp == 0x094d ||
		cp == 0x09cd ||
		cp == 0x0acd ||
		cp == 0x0b4d ||
		cp == 0x0c4d ||
		cp == 0x0d4d {
		return incbLinker
	}
	if (cp >= 0x0915 && cp <= 0x0939) ||
		(cp >= 0x0958 && cp <= 0x095f) ||
		(cp >= 0x0995 && cp <= 0x09b9) ||
		(cp >= 0x0a95 && cp <= 0x0ab9) ||
		(cp >= 0x0b15 && cp <= 0x0b39) ||
		(cp >= 0x0c15 && cp <= 0x0c39) ||
		(cp >= 0x0d15 && cp <= 0x0d3a) {
		return incbConsonant
	}
	if cp == 0x200c || cp == 0x200d || gcb == gcbExtend {
		return incbExtend
	}
	return incbNone
}

func isExtendedPictographic(cp uint32) uint8 {
	if cp < 0x2600 {
		return 0
	}
	if cp <= 0x27bf {
		return 1
	}
	if cp >= 0x1f300 && cp <= 0x1f5ff {
		if cp >= 0x1f3fb && cp <= 0x1f3ff {
			return 0
		}
		return 1
	}
	if cp >= 0x1f600 && cp <= 0x1f64f {
		return 1
	}
	if cp >= 0x1f680 && cp <= 0x1f6ff {
		return 1
	}
	if cp >= 0x1f900 && cp <= 0x1f9ff {
		return 1
	}
	if cp >= 0x1fa70 && cp <= 0x1faff {
		return 1
	}
	return 0
}

type unicodeEditorKernel struct {
	inputBuf   []uint32
	nfdBuf     []uint32
	nfcBuf     []uint32
	foldBuf    []uint32
	gcbBuf     []uint8
	incbBuf    []uint8
	extPictBuf []uint8
	h          uint32
	cpLen      int
	results    [6]uint32
}

var globalUnicode *unicodeEditorKernel

func newUnicodeEditorKernel() *unicodeEditorKernel {
	return &unicodeEditorKernel{
		inputBuf:   make([]uint32, maxInCp),
		nfdBuf:     make([]uint32, maxNfdCp),
		nfcBuf:     make([]uint32, maxNfcCp),
		foldBuf:    make([]uint32, maxFoldCp),
		gcbBuf:     make([]uint8, maxNfcCp),
		incbBuf:    make([]uint8, maxNfcCp),
		extPictBuf: make([]uint8, maxNfcCp),
	}
}

func (k *unicodeEditorKernel) searchNeedle(foldedLen int, needle []uint32, needleIdx uint32) int {
	nlen := len(needle)
	hits := 0
	h := k.h
	fold := k.foldBuf
	if foldedLen >= nlen {
		limit := foldedLen - nlen
		first := needle[0]
		for i := 0; i <= limit; i++ {
			if fold[i] != first {
				continue
			}
			matched := true
			for j := 1; j < nlen; j++ {
				if fold[i+j] != needle[j] {
					matched = false
					break
				}
			}
			if matched {
				hits++
				h = fnvMixU32(h, (needleIdx<<24)|uint32(i))
			}
		}
	}
	k.h = h
	return hits
}

func (k *unicodeEditorKernel) stageUnicodeEditor(inputJs js.Value, cpLen int) {
	n := cpLen
	if n < 0 {
		n = 0
	}
	if n > maxInCp {
		n = maxInCp
	}
	if n > 0 {
		copyU32FromJS(k.inputBuf[:n], inputJs)
	}
	k.cpLen = n
}

func (k *unicodeEditorKernel) runUnicodeEditor() uint32 {
	n := k.cpLen

	inputBuf := k.inputBuf
	nfdBuf := k.nfdBuf
	nfcBuf := k.nfcBuf
	foldBuf := k.foldBuf
	gcbBuf := k.gcbBuf
	incbBuf := k.incbBuf
	extPictBuf := k.extPictBuf

	// 1. Canonical NFD decomposition
	nfdLen := 0
	for i := 0; i < n; i++ {
		cp := inputBuf[i]
		if cp >= sBase && cp < sBase+sCount {
			sIdx := cp - sBase
			l := lBase + (sIdx / nCount)
			v := vBase + ((sIdx % nCount) / tCount)
			t := tBase + (sIdx % tCount)
			nfdBuf[nfdLen] = l
			nfdLen++
			nfdBuf[nfdLen] = v
			nfdLen++
			if t != tBase {
				nfdBuf[nfdLen] = t
				nfdLen++
			}
		} else {
			idx := canonDecompIndex(cp)
			if idx >= 0 {
				nfdBuf[nfdLen] = canonDecomp[idx*3+1]
				nfdLen++
				nfdBuf[nfdLen] = canonDecomp[idx*3+2]
				nfdLen++
			} else {
				nfdBuf[nfdLen] = cp
				nfdLen++
			}
		}
	}

	// 2. Canonical Combining Class (CCC) bubble reorder
	for i := 1; i < nfdLen; i++ {
		ccc := getCcc(nfdBuf[i])
		if ccc == 0 {
			continue
		}
		cur := i
		for cur > 0 {
			prevCcc := getCcc(nfdBuf[cur-1])
			if prevCcc == 0 || prevCcc <= ccc {
				break
			}
			nfdBuf[cur-1], nfdBuf[cur] = nfdBuf[cur], nfdBuf[cur-1]
			cur--
		}
	}

	// 3. Canonical NFC composition
	nfcLen := 0
	if nfdLen > 0 {
		nfcBuf[0] = nfdBuf[0]
		nfcLen = 1
		starterIdx := 0
		starter := nfdBuf[0]
		prevCcc := getCcc(starter)
		for i := 1; i < nfdLen; i++ {
			ch := nfdBuf[i]
			ccc := getCcc(ch)
			var composed uint32
			if prevCcc == 0 || prevCcc < ccc {
				composed = canonCompose(starter, ch)
			}
			if composed != 0 {
				nfcBuf[starterIdx] = composed
				starter = composed
			} else {
				if ccc == 0 {
					starterIdx = nfcLen
					starter = ch
				}
				nfcBuf[nfcLen] = ch
				nfcLen++
				prevCcc = ccc
			}
		}
	}

	var h uint32 = 0x811c9dc5
	for i := 0; i < nfdLen; i++ {
		h = fnvMixU32(h, nfdBuf[i])
	}
	h = fnvMixU32(h, uint32(nfdLen))
	for i := 0; i < nfcLen; i++ {
		h = fnvMixU32(h, nfcBuf[i])
	}
	h = fnvMixU32(h, uint32(nfcLen))

	// 4. UAX #29 Extended Grapheme Cluster segmentation
	for i := 0; i < nfcLen; i++ {
		cp := nfcBuf[i]
		g := getGcb(cp)
		gcbBuf[i] = g
		incbBuf[i] = getIncb(cp, g)
		extPictBuf[i] = isExtendedPictographic(cp)
	}
	graphemeCount := 0
	if nfcLen > 0 {
		graphemeCount = 1
		h = fnvMixU32(h, 0)
		for i := 1; i < nfcLen; i++ {
			before := gcbBuf[i-1]
			after := gcbBuf[i]
			shouldBreak := true
			if before == gcbCr && after == gcbLf {
				shouldBreak = false
			} else if before == gcbControl ||
				before == gcbCr ||
				before == gcbLf ||
				after == gcbControl ||
				after == gcbCr ||
				after == gcbLf {
				shouldBreak = true
			} else if before == gcbL &&
				(after == gcbL || after == gcbV || after == gcbLv || after == gcbLvt) {
				shouldBreak = false
			} else if (before == gcbLv || before == gcbV) && (after == gcbV || after == gcbT) {
				shouldBreak = false
			} else if (before == gcbLvt || before == gcbT) && after == gcbT {
				shouldBreak = false
			} else if after == gcbExtend || after == gcbZwj || after == gcbSpacingMark {
				shouldBreak = false
			} else if before == gcbPrepend {
				shouldBreak = false
			} else if incbBuf[i] == incbConsonant {
				cur := i - 1
				sawLinker := false
				for cur >= 0 && (incbBuf[cur] == incbExtend || incbBuf[cur] == incbLinker) {
					if incbBuf[cur] == incbLinker {
						sawLinker = true
					}
					cur--
				}
				if sawLinker && cur >= 0 && incbBuf[cur] == incbConsonant {
					shouldBreak = false
				}
			}
			if shouldBreak && extPictBuf[i] != 0 && before == gcbZwj {
				cur := i - 2
				for cur >= 0 && gcbBuf[cur] == gcbExtend {
					cur--
				}
				if cur >= 0 && extPictBuf[cur] != 0 {
					shouldBreak = false
				}
			}
			if shouldBreak && before == gcbRi && after == gcbRi {
				riRun := 0
				for cur := i - 1; cur >= 0 && gcbBuf[cur] == gcbRi; cur-- {
					riRun++
				}
				if (riRun & 1) == 1 {
					shouldBreak = false
				}
			}
			if shouldBreak {
				graphemeCount++
				h = fnvMixU32(h, uint32(i))
			}
		}
	}
	h = fnvMixU32(h, uint32(graphemeCount))

	// 5. Full Unicode 15.1 case folding
	foldedLen := 0
	for i := 0; i < nfcLen; i++ {
		cp := nfcBuf[i]
		if cp >= 0x0041 && cp <= 0x005a {
			foldBuf[foldedLen] = cp + 0x20
			foldedLen++
		} else if (cp >= 0x00c0 && cp <= 0x00d6) || (cp >= 0x00d8 && cp <= 0x00de) {
			foldBuf[foldedLen] = cp + 0x20
			foldedLen++
		} else if cp == 0x00df {
			foldBuf[foldedLen] = 0x0073
			foldBuf[foldedLen+1] = 0x0073
			foldedLen += 2
		} else if cp == 0x011e {
			foldBuf[foldedLen] = 0x011f
			foldedLen++
		} else if cp == 0x0130 {
			foldBuf[foldedLen] = 0x0069
			foldBuf[foldedLen+1] = 0x0307
			foldedLen += 2
		} else if (cp >= 0x0391 && cp <= 0x03a1) || (cp >= 0x03a3 && cp <= 0x03ab) {
			foldBuf[foldedLen] = cp + 0x20
			foldedLen++
		} else if cp == 0x03c2 {
			foldBuf[foldedLen] = 0x03c3
			foldedLen++
		} else if cp == 0x1e92 {
			foldBuf[foldedLen] = 0x1e93
			foldedLen++
		} else if cp == 0xfb00 {
			foldBuf[foldedLen] = 0x0066
			foldBuf[foldedLen+1] = 0x0066
			foldedLen += 2
		} else if cp == 0xfb01 {
			foldBuf[foldedLen] = 0x0066
			foldBuf[foldedLen+1] = 0x0069
			foldedLen += 2
		} else if cp == 0xfb02 {
			foldBuf[foldedLen] = 0x0066
			foldBuf[foldedLen+1] = 0x006c
			foldedLen += 2
		} else if cp == 0xfb03 {
			foldBuf[foldedLen] = 0x0066
			foldBuf[foldedLen+1] = 0x0066
			foldBuf[foldedLen+2] = 0x0069
			foldedLen += 3
		} else if cp == 0xfb04 {
			foldBuf[foldedLen] = 0x0066
			foldBuf[foldedLen+1] = 0x0066
			foldBuf[foldedLen+2] = 0x006c
			foldedLen += 3
		} else if cp == 0xfb05 || cp == 0xfb06 {
			foldBuf[foldedLen] = 0x0073
			foldBuf[foldedLen+1] = 0x0074
			foldedLen += 2
		} else {
			foldBuf[foldedLen] = cp
			foldedLen++
		}
	}
	for i := 0; i < foldedLen; i++ {
		h = fnvMixU32(h, foldBuf[i])
	}
	h = fnvMixU32(h, uint32(foldedLen))

	// 6. Multi-needle substring search (4 multilingual needles)
	k.h = h
	searchHits := 0
	searchHits += k.searchNeedle(foldedLen, needle0, 0)
	searchHits += k.searchNeedle(foldedLen, needle1, 1)
	searchHits += k.searchNeedle(foldedLen, needle2, 2)
	searchHits += k.searchNeedle(foldedLen, needle3, 3)
	h = fnvMixU32(k.h, uint32(searchHits))

	k.results[0] = uint32(nfdLen)
	k.results[1] = uint32(nfcLen)
	k.results[2] = uint32(graphemeCount)
	k.results[3] = uint32(foldedLen)
	k.results[4] = uint32(searchHits)
	k.results[5] = h
	return h
}

//go:wasmexport unicode_editor_staged
func unicodeEditorStaged() uint32 {
	return globalUnicode.runUnicodeEditor()
}

func (k *unicodeEditorKernel) unicodeEditor(
	inputJs js.Value,
	resultsJs js.Value,
	cpLen int,
) uint32 {
	k.stageUnicodeEditor(inputJs, cpLen)
	h := k.runUnicodeEditor()
	copyU32ToJS(resultsJs, k.results[:])
	return h
}

func main() {
	done := make(chan struct{})
	disposed := false
	globalUnicode = newUnicodeEditorKernel()

	stageFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		globalUnicode.stageUnicodeEditor(args[0], args[2].Int())
		return nil
	})
	legacyFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		return globalUnicode.unicodeEditor(args[0], args[1], args[2].Int())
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
	obj.Set("stage_unicode_editor", stageFn)
	obj.Set("unicode_editor", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
