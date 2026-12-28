// server-ssr-template-v1 Go/Wasm kernel (Track A) — exact mirror of
// server_ssr_kernel.dart and server_ssr_kernel.c.
//
// Parses the frozen 91,442-byte 1,000-record catalog fixture, validates every
// UTF-8 string field, renders every HTML response body with text/attribute/URL
// escaping and decimal/price/date formatting, and computes the FNV-1a digest
// of the framed output stream (oracle 0x7c5fa247).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	fixtureMagic      uint32 = 0x31465353
	outputMagic       uint32 = 0x314f5353
	recordsCount      uint32 = 1000
	tokensPerResponse uint32 = 23
	maxOutputBytes           = 524288
)

var (
	litHeader    = []byte(`<!doctype html><html lang="en"><body><article data-product="`)
	litH1Open    = []byte(`"><h1>`)
	litUserOpen  = []byte(`</h1><p data-user="`)
	litAria      = []byte(`" aria-label="Catalog for `)
	litHello     = []byte(`">Hello, `)
	litPriceOpen = []byte(`.</p><p class="price" data-cents="`)
	litUsd       = []byte(`">USD `)
	litHrefOpen  = []byte(`</p><a href="/catalog/`)
	litQueryFor  = []byte(`?for=`)
	litTimeOpen  = []byte(`">Open</a><time datetime="`)
	litTimeMid   = []byte(`">`)
	litFooter    = []byte(`</time></article></body></html>`)

	entAmp   = []byte(`&amp;`)
	entLt    = []byte(`&lt;`)
	entGt    = []byte(`&gt;`)
	entQuot  = []byte(`&quot;`)
	entApos  = []byte(`&#39;`)
	hexUpper = [16]byte{'0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'A', 'B', 'C', 'D', 'E', 'F'}

	uint8ArrayCtor js.Value
)

type ssrState struct {
	out     [maxOutputBytes]byte
	digits  [10]byte
	fixture []byte

	outAt     int
	outFailed bool
	cur       int
	curFailed bool

	cTextEscapes      uint32
	cAttributeEscapes uint32
	cUrlEscapes       uint32
	cIntegerFormats   uint32
	cDateFormats      uint32

	strOff     int
	strLen     int
	fixtureLen int
	results    [12]uint32
}

var ssr ssrState

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func (s *ssrState) readU32LE(off int) uint32 {
	b := s.fixture
	return uint32(b[off]) |
		(uint32(b[off+1]) << 8) |
		(uint32(b[off+2]) << 16) |
		(uint32(b[off+3]) << 24)
}

func (s *ssrState) outByte(v byte) {
	if s.outFailed {
		return
	}
	if s.outAt >= maxOutputBytes {
		s.outFailed = true
		return
	}
	s.out[s.outAt] = v
	s.outAt++
}

func (s *ssrState) outBytes(p []byte) {
	if s.outFailed {
		return
	}
	n := len(p)
	if s.outAt+n > maxOutputBytes {
		s.outFailed = true
		return
	}
	copy(s.out[s.outAt:], p)
	s.outAt += n
}

func (s *ssrState) outU32LE(v uint32) {
	s.outByte(byte(v))
	s.outByte(byte(v >> 8))
	s.outByte(byte(v >> 16))
	s.outByte(byte(v >> 24))
}

func (s *ssrState) outOverwriteU32LE(at int, v uint32) {
	s.out[at] = byte(v)
	s.out[at+1] = byte(v >> 8)
	s.out[at+2] = byte(v >> 16)
	s.out[at+3] = byte(v >> 24)
}

func (s *ssrState) writeDecimal(value uint32, minimum int) {
	v := value
	n := 0
	for {
		s.digits[n] = byte(48 + v%10)
		n++
		v /= 10
		if v == 0 && n >= minimum {
			break
		}
	}
	for n > 0 {
		n--
		s.outByte(s.digits[n])
	}
}

func (s *ssrState) writeTextEscaped(off, n int) {
	b := s.fixture
	for i := 0; i < n; i++ {
		c := b[off+i]
		switch c {
		case 38:
			s.outBytes(entAmp)
		case 60:
			s.outBytes(entLt)
		case 62:
			s.outBytes(entGt)
		default:
			s.outByte(c)
		}
	}
}

func (s *ssrState) writeAttrEscaped(off, n int) {
	b := s.fixture
	for i := 0; i < n; i++ {
		c := b[off+i]
		switch c {
		case 38:
			s.outBytes(entAmp)
		case 60:
			s.outBytes(entLt)
		case 62:
			s.outBytes(entGt)
		case 34:
			s.outBytes(entQuot)
		case 39:
			s.outBytes(entApos)
		default:
			s.outByte(c)
		}
	}
}

func isUnreserved(c byte) bool {
	return (c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c == 45 ||
		c == 46 ||
		c == 95 ||
		c == 126
}

func (s *ssrState) writeUrlComponent(off, n int) {
	b := s.fixture
	for i := 0; i < n; i++ {
		c := b[off+i]
		if isUnreserved(c) {
			s.outByte(c)
		} else {
			s.outByte(37)
			s.outByte(hexUpper[c>>4])
			s.outByte(hexUpper[c&15])
		}
	}
}

func (s *ssrState) writeDate(ymd uint32) bool {
	year := ymd / 10000
	month := (ymd / 100) % 100
	day := ymd % 100
	if year < 2026 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 28 {
		return false
	}
	s.writeDecimal(year, 4)
	s.outByte(45)
	s.writeDecimal(month, 2)
	s.outByte(45)
	s.writeDecimal(day, 2)
	return true
}

func (s *ssrState) writePrice(cents uint32) {
	s.writeDecimal(cents/100, 1)
	s.outByte(46)
	s.writeDecimal(cents%100, 2)
}

func (s *ssrState) validUtf8(off, n int) bool {
	b := s.fixture
	i := 0
	for i < n {
		c := b[off+i]
		i++
		if c < 0x80 {
			continue
		}
		var need int
		var minVal uint32
		var value uint32
		if (c & 0xe0) == 0xc0 {
			need = 1
			minVal = 0x80
			value = uint32(c & 0x1f)
		} else if (c & 0xf0) == 0xe0 {
			need = 2
			minVal = 0x800
			value = uint32(c & 0x0f)
		} else if (c & 0xf8) == 0xf0 {
			need = 3
			minVal = 0x10000
			value = uint32(c & 0x07)
		} else {
			return false
		}
		if i+need > n {
			return false
		}
		for j := 0; j < need; j++ {
			d := b[off+i]
			i++
			if (d & 0xc0) != 0x80 {
				return false
			}
			value = (value << 6) | uint32(d&0x3f)
		}
		if value < minVal || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff) {
			return false
		}
	}
	return true
}

func (s *ssrState) parseU32(end int) uint32 {
	if s.curFailed || s.cur > end || end-s.cur < 4 {
		s.curFailed = true
		return 0
	}
	v := s.readU32LE(s.cur)
	s.cur += 4
	return v
}

func (s *ssrState) parseString(end int) {
	length := s.parseU32(end)
	if s.curFailed || length > 65536 || s.cur > end || int(length) > end-s.cur {
		s.curFailed = true
		return
	}
	n := int(length)
	if !s.validUtf8(s.cur, n) {
		s.curFailed = true
		return
	}
	s.strOff = s.cur
	s.strLen = n
	s.cur += n
}

func (s *ssrState) renderRecord(
	productId, userId, priceCents, dateYmd uint32,
	nameOff, nameN, userOff, userN, slugOff, slugN int,
) bool {
	s.outBytes(litHeader)
	s.writeDecimal(productId, 1)
	s.cIntegerFormats++
	s.outBytes(litH1Open)
	s.writeTextEscaped(nameOff, nameN)
	s.cTextEscapes++
	s.outBytes(litUserOpen)
	s.writeDecimal(userId, 1)
	s.cIntegerFormats++
	s.outBytes(litAria)
	s.writeAttrEscaped(userOff, userN)
	s.cAttributeEscapes++
	s.outBytes(litHello)
	s.writeTextEscaped(userOff, userN)
	s.cTextEscapes++
	s.outBytes(litPriceOpen)
	s.writeDecimal(priceCents, 1)
	s.cIntegerFormats++
	s.outBytes(litUsd)
	s.writePrice(priceCents)
	s.cIntegerFormats++
	s.outBytes(litHrefOpen)
	s.writeUrlComponent(slugOff, slugN)
	s.cUrlEscapes++
	s.outBytes(litQueryFor)
	s.writeUrlComponent(userOff, userN)
	s.cUrlEscapes++
	s.outBytes(litTimeOpen)
	if !s.writeDate(dateYmd) {
		return false
	}
	s.cDateFormats++
	s.outBytes(litTimeMid)
	if !s.writeDate(dateYmd) {
		return false
	}
	s.cDateFormats++
	s.outBytes(litFooter)
	return !s.outFailed
}

func stageSsrRender(_ js.Value, args []js.Value) any {
	fixtureJs := args[0]
	fixtureLen := args[2].Int()
	ssr.fixtureLen = fixtureLen
	if fixtureLen >= 8 {
		if cap(ssr.fixture) < fixtureLen {
			ssr.fixture = make([]byte, fixtureLen)
		}
		ssr.fixture = ssr.fixture[:fixtureLen]
		js.CopyBytesToGo(ssr.fixture, fixtureJs)
	}
	return nil
}

func runSsrRender() int32 {
	fixtureLen := ssr.fixtureLen
	if fixtureLen < 8 {
		return -1
	}

	ssr.outAt = 0
	ssr.outFailed = false
	ssr.cur = 0
	ssr.curFailed = false
	ssr.cTextEscapes = 0
	ssr.cAttributeEscapes = 0
	ssr.cUrlEscapes = 0
	ssr.cIntegerFormats = 0
	ssr.cDateFormats = 0

	if ssr.parseU32(fixtureLen) != fixtureMagic || ssr.curFailed {
		return -2
	}
	if ssr.parseU32(fixtureLen) != recordsCount || ssr.curFailed {
		return -3
	}

	ssr.outU32LE(outputMagic)
	ssr.outU32LE(recordsCount)
	if ssr.outFailed {
		return -4
	}

	for index := uint32(0); index < recordsCount; index++ {
		productId := ssr.parseU32(fixtureLen)
		userId := ssr.parseU32(fixtureLen)
		priceCents := ssr.parseU32(fixtureLen)
		dateYmd := ssr.parseU32(fixtureLen)
		ssr.parseString(fixtureLen)
		nameOff, nameN := ssr.strOff, ssr.strLen
		ssr.parseString(fixtureLen)
		userOff, userN := ssr.strOff, ssr.strLen
		ssr.parseString(fixtureLen)
		slugOff, slugN := ssr.strOff, ssr.strLen
		if ssr.curFailed {
			return -5
		}

		lengthAt := ssr.outAt
		ssr.outU32LE(0)
		start := ssr.outAt
		if !ssr.renderRecord(
			productId, userId, priceCents, dateYmd,
			nameOff, nameN, userOff, userN, slugOff, slugN,
		) {
			return -6
		}
		bodyLen := uint32(ssr.outAt - start)
		ssr.outOverwriteU32LE(lengthAt, bodyLen)
	}

	if ssr.curFailed || ssr.cur != fixtureLen {
		return -7
	}
	if ssr.outFailed {
		return -8
	}

	fnv := uint32(0x811c9dc5)
	for i := 0; i < ssr.outAt; i++ {
		fnv = (fnv ^ uint32(ssr.out[i])) * 0x01000193
	}

	ssr.results[0] = recordsCount
	ssr.results[1] = recordsCount * 7
	ssr.results[2] = recordsCount * tokensPerResponse
	ssr.results[3] = ssr.cTextEscapes
	ssr.results[4] = ssr.cAttributeEscapes
	ssr.results[5] = ssr.cUrlEscapes
	ssr.results[6] = ssr.cIntegerFormats
	ssr.results[7] = ssr.cDateFormats
	ssr.results[8] = uint32(fixtureLen)
	ssr.results[9] = uint32(ssr.outAt)
	ssr.results[10] = fnv
	ssr.results[11] = 0
	return 0
}

//go:wasmexport ssr_render_staged
func ssrRenderStaged() int32 {
	return runSsrRender()
}

//go:wasmexport ssr_render_out
func ssrRenderOut(i uint32) uint32 {
	return ssr.results[i]
}

func ssrRender(this js.Value, args []js.Value) any {
	stageSsrRender(this, args)
	status := runSsrRender()
	if status != 0 {
		return int(status)
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&ssr.results[0])), len(ssr.results)*4)
	js.CopyBytesToJS(asUint8Array(args[1]), raw)
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	stageFn := js.FuncOf(stageSsrRender)
	legacyFn := js.FuncOf(ssrRender)
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_ssr_render", stageFn)
	obj.Set("ssr_render", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
}
