//go:build js && wasm

// document-pdf-viewer Go / Wasm (Bundled GC) Track A kernel — exact port of
// benchmarks/multilang-wasm/document-pdf-viewer/pdf_engine.c & pdf_engine.dart:
// same object table, Type3 font/ToUnicode/CharProcs, content stream parser,
// search hits, telemetry counters, and rasterizer.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	inputCapacity  = 1048576
	pageCapacity   = 128
	textCapacity   = 96
	objectCapacity = 512
	pdfWidth       = 1224
	pdfHeight      = 1584
	rgbaBytes      = pdfWidth * pdfHeight * 4
	notFound       = uint32(0xffffffff)
)

var (
	uint8ArrayCtor  = js.Global().Get("Uint8Array")
	uint32ArrayCtor = js.Global().Get("Uint32Array")
	arrayBufferCtor = js.Global().Get("ArrayBuffer")
)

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

var (
	tokLS          = []byte("<<")
	tokRS          = []byte(">>")
	tokR           = []byte("R")
	tokLength      = []byte("/Length")
	tokStream      = []byte("stream")
	tokEndstream   = []byte("endstream")
	tokBegincmap   = []byte("begincmap")
	tokEndcmap     = []byte("endcmap")
	tokD1          = []byte("d1")
	tokRe          = []byte("re")
	tokF           = []byte("f")
	tokType        = []byte("/Type")
	tokFont        = []byte("/Font")
	tokSubtype     = []byte("/Subtype")
	tokType3       = []byte("/Type3")
	tokFontMatrix  = []byte("/FontMatrix [0.125 0 0 0.125 0 0]")
	tokToUnicode   = []byte("/ToUnicode")
	tokCharProcs   = []byte("/CharProcs")
	tokDifferences = []byte("/Differences")
	tokFirstChar   = []byte("/FirstChar")
	tokLastChar    = []byte("/LastChar")
	tokWidths      = []byte("/Widths")
	tokBT          = []byte("BT")
	tokF1          = []byte("F1")
	tokSlashF1     = []byte("/F1")
	tokTf          = []byte("Tf")
	tokTd          = []byte("Td")
	tokTj          = []byte("Tj")
	tokET          = []byte("ET")
	tokPdfHeader   = []byte("%PDF-1.7\n")
	tokStartxref   = []byte("startxref")
	tokXref        = []byte("xref")
	tokTrailer     = []byte("trailer")
	tokSize        = []byte("/Size")
	tokRoot        = []byte("/Root")
	tokObj         = []byte("obj")
	tokEndobj      = []byte("endobj")
	tokCatalog     = []byte("/Catalog")
	tokPages       = []byte("/Pages")
	tokCount       = []byte("/Count")
	tokKids        = []byte("/Kids")
	tokPage        = []byte("/Page")
	tokParent      = []byte("/Parent")
	tokMediaBox    = []byte("/MediaBox [0 0 612 792]")
	tokResources   = []byte("/Resources")
	tokContents    = []byte("/Contents")
	tokLB          = []byte("[")
	tokRB          = []byte("]")
)

type pdfEngine struct {
	input         [inputCapacity]byte
	objectOffsets [objectCapacity]uint32
	objectEnds    [objectCapacity]uint32
	pageText      [pageCapacity][textCapacity]byte
	pageCodes     [pageCapacity][textCapacity]byte
	pageLengths   [pageCapacity]uint32
	pageX         [pageCapacity]uint32
	pageY         [pageCapacity]uint32
	pageFontSize  [pageCapacity]uint32
	unicodeMap    [256]byte
	unicodeValid  [256]byte
	glyphRows     [256][7]byte
	glyphWidths   [256]uint32
	hitPages      [pageCapacity]uint32
	counters      [9]uint32
	rgba          [rgbaBytes]byte

	inputLength uint32
	objectCount uint32
	hits        uint32
	lastError   uint32
}

func isWs(c byte) bool {
	return c == 0 || c == 9 || c == 10 || c == 12 || c == 13 || c == 32
}

func isDigit(c byte) bool {
	return c >= '0' && c <= '9'
}

func isDelimiter(c byte) bool {
	return isWs(c) || c == '/' || c == '<' || c == '>' || c == '[' || c == ']' ||
		c == '(' || c == ')' || c == '%'
}

func hexValue(c byte) int {
	if c >= '0' && c <= '9' {
		return int(c - '0')
	}
	if c >= 'a' && c <= 'f' {
		return int(c-'a') + 10
	}
	if c >= 'A' && c <= 'F' {
		return int(c-'A') + 10
	}
	return -1
}

func (e *pdfEngine) skipWs(at *uint32, end uint32) {
	for *at < end {
		c := e.input[*at]
		if isWs(c) {
			*at++
			continue
		}
		if c == '%' {
			for *at < end && e.input[*at] != '\n' && e.input[*at] != '\r' {
				*at++
			}
			continue
		}
		break
	}
}

func (e *pdfEngine) literalAt(at, end uint32, text []byte) bool {
	n := uint32(len(text))
	if at > end || end-at < n {
		return false
	}
	for i := uint32(0); i < n; i++ {
		if e.input[at+i] != text[i] {
			return false
		}
	}
	return true
}

func (e *pdfEngine) findRange(at, end uint32, text []byte) uint32 {
	n := uint32(len(text))
	for at <= end && end-at >= n {
		if e.literalAt(at, end, text) {
			return at
		}
		at++
	}
	return notFound
}

func (e *pdfEngine) readUint(at *uint32, end uint32, value *uint32) bool {
	e.skipWs(at, end)
	if *at >= end || !isDigit(e.input[*at]) {
		return false
	}
	var result uint32
	for *at < end && isDigit(e.input[*at]) {
		d := uint32(e.input[*at] - '0')
		if result > (0xffffffff-d)/10 {
			return false
		}
		result = result*10 + d
		*at++
	}
	*value = result
	return true
}

func (e *pdfEngine) readInt(at *uint32, end uint32, value *int32) bool {
	e.skipWs(at, end)
	negative := false
	if *at < end && e.input[*at] == '-' {
		negative = true
		*at++
	}
	var n uint32
	if !e.readUint(at, end, &n) || n > 0x7fffffff {
		return false
	}
	if negative {
		*value = -int32(n)
	} else {
		*value = int32(n)
	}
	return true
}

func (e *pdfEngine) matchToken(at *uint32, end uint32, token []byte) bool {
	e.skipWs(at, end)
	if !e.literalAt(*at, end, token) {
		return false
	}
	n := uint32(len(token))
	if *at+n < end && !isDelimiter(e.input[*at+n]) {
		return false
	}
	*at += n
	return true
}

func (e *pdfEngine) keyAt(at, end uint32, key []byte) bool {
	n := uint32(len(key))
	return e.literalAt(at, end, key) &&
		(at == 0 || isDelimiter(e.input[at-1])) &&
		(at+n == end || isDelimiter(e.input[at+n]))
}

func (e *pdfEngine) findKey(start, end uint32, key []byte) uint32 {
	n := uint32(len(key))
	for at := start; at <= end && end-at >= n; at++ {
		if e.keyAt(at, end, key) {
			return at
		}
	}
	return notFound
}

func (e *pdfEngine) findDirectKey(start, end uint32, key []byte) uint32 {
	cur := start
	e.skipWs(&cur, end)
	if !e.literalAt(cur, end, tokLS) {
		return notFound
	}
	var depth uint32
	for cur < end {
		if e.input[cur] == '%' {
			for cur < end && e.input[cur] != '\n' && e.input[cur] != '\r' {
				cur++
			}
			continue
		}
		if e.input[cur] == '(' {
			stringDepth := uint32(1)
			cur++
			for cur < end && stringDepth != 0 {
				if e.input[cur] == '\\' {
					if cur+1 < end {
						cur += 2
					} else {
						cur++
					}
					continue
				}
				if e.input[cur] == '(' {
					stringDepth++
				} else if e.input[cur] == ')' {
					stringDepth--
				}
				cur++
			}
			if stringDepth != 0 {
				return notFound
			}
			continue
		}
		if e.literalAt(cur, end, tokLS) {
			depth++
			cur += 2
			continue
		}
		if e.literalAt(cur, end, tokRS) {
			if depth == 0 {
				return notFound
			}
			depth--
			cur += 2
			if depth == 0 {
				return notFound
			}
			continue
		}
		if depth == 1 && e.keyAt(cur, end, key) {
			return cur
		}
		cur++
	}
	return notFound
}

func (e *pdfEngine) dictionaryAfter(start, end uint32, key []byte, ds, de *uint32) bool {
	at := e.findDirectKey(start, end, key)
	if at == notFound {
		return false
	}
	cur := at + uint32(len(key))
	e.skipWs(&cur, end)
	if !e.literalAt(cur, end, tokLS) {
		return false
	}
	*ds = cur
	var depth uint32
	for cur < end {
		if e.input[cur] == '(' {
			stringDepth := uint32(1)
			cur++
			for cur < end && stringDepth != 0 {
				if e.input[cur] == '\\' {
					if cur+1 < end {
						cur += 2
					} else {
						cur++
					}
					continue
				}
				if e.input[cur] == '(' {
					stringDepth++
				} else if e.input[cur] == ')' {
					stringDepth--
				}
				cur++
			}
			if stringDepth != 0 {
				return false
			}
			continue
		}
		if e.literalAt(cur, end, tokLS) {
			depth++
			cur += 2
			continue
		}
		if e.literalAt(cur, end, tokRS) {
			if depth == 0 {
				return false
			}
			depth--
			cur += 2
			if depth == 0 {
				*de = cur
				return true
			}
			continue
		}
		cur++
	}
	return false
}

func (e *pdfEngine) directRefAfter(start, end uint32, key []byte, id *uint32) bool {
	at := e.findDirectKey(start, end, key)
	if at == notFound {
		return false
	}
	cur := at + uint32(len(key))
	var gen uint32
	return e.readUint(&cur, end, id) && e.readUint(&cur, end, &gen) &&
		gen == 0 && e.matchToken(&cur, end, tokR)
}

func (e *pdfEngine) refAfter(start, end uint32, key []byte, id *uint32) bool {
	at := e.findKey(start, end, key)
	if at == notFound {
		return false
	}
	cur := at + uint32(len(key))
	var gen uint32
	return e.readUint(&cur, end, id) && e.readUint(&cur, end, &gen) &&
		gen == 0 && e.matchToken(&cur, end, tokR)
}

func (e *pdfEngine) objectRange(id uint32, start, end *uint32) bool {
	if id == 0 || id > e.objectCount {
		return false
	}
	off := e.objectOffsets[id]
	oe := e.objectEnds[id]
	if off == 0 || oe <= off {
		return false
	}
	*start = off
	*end = oe
	return true
}

func (e *pdfEngine) objectHas(id uint32, key, name []byte) bool {
	var s, oe uint32
	if !e.objectRange(id, &s, &oe) {
		return false
	}
	at := e.findKey(s, oe, key)
	if at == notFound {
		return false
	}
	cur := at + uint32(len(key))
	e.skipWs(&cur, oe)
	return e.keyAt(cur, oe, name)
}

func (e *pdfEngine) streamRange(id uint32, start, end *uint32) bool {
	var os, oe, length uint32
	if !e.objectRange(id, &os, &oe) {
		return false
	}
	lengthAt := e.findKey(os, oe, tokLength)
	streamAt := e.findRange(os, oe, tokStream)
	if lengthAt == notFound || streamAt == notFound {
		return false
	}
	at := lengthAt + 7
	if !e.readUint(&at, oe, &length) {
		return false
	}
	at = streamAt + 6
	if at < oe && e.input[at] == '\r' {
		at++
	}
	if at >= oe || e.input[at] != '\n' {
		return false
	}
	at++
	if length > oe-at {
		return false
	}
	*start = at
	*end = at + length
	at += length
	if at < oe && e.input[at] == '\r' {
		at++
	}
	if at < oe && e.input[at] == '\n' {
		at++
	}
	return e.literalAt(at, oe, tokEndstream)
}

func (e *pdfEngine) parseToUnicode(id uint32) bool {
	var s, end uint32
	if !e.streamRange(id, &s, &end) ||
		e.findRange(s, end, tokBegincmap) == notFound ||
		e.findRange(s, end, tokEndcmap) == notFound {
		return false
	}
	at := s
	var mappings uint32
	for at+11 <= end {
		if e.input[at] != '<' || e.input[at+3] != '>' {
			at++
			continue
		}
		a := hexValue(e.input[at+1])
		b := hexValue(e.input[at+2])
		p := at + 4
		e.skipWs(&p, end)
		if a < 0 || b < 0 || p+6 > end || e.input[p] != '<' || e.input[p+5] != '>' {
			at++
			continue
		}
		h0 := hexValue(e.input[p+1])
		h1 := hexValue(e.input[p+2])
		h2 := hexValue(e.input[p+3])
		h3 := hexValue(e.input[p+4])
		code := uint32(a*16 + b)
		scalar := h0*4096 + h1*256 + h2*16 + h3
		if h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0 || scalar > 127 || e.unicodeValid[code] != 0 {
			return false
		}
		e.unicodeMap[code] = byte(scalar)
		e.unicodeValid[code] = 1
		mappings++
		at = p + 6
	}
	return mappings > 0
}

func (e *pdfEngine) sameName(at, length, other, otherLength uint32) bool {
	if length != otherLength {
		return false
	}
	for i := uint32(0); i < length; i++ {
		if e.input[at+i] != e.input[other+i] {
			return false
		}
	}
	return true
}

func (e *pdfEngine) charprocRef(cpStart, cpEnd, nameAt, nameLength uint32, id *uint32) bool {
	cur := cpStart
	for cur < cpEnd {
		e.skipWs(&cur, cpEnd)
		if cur >= cpEnd || e.input[cur] != '/' {
			return false
		}
		cur++
		start := cur
		for cur < cpEnd && !isDelimiter(e.input[cur]) {
			cur++
		}
		length := cur - start
		var object, gen uint32
		if !e.readUint(&cur, cpEnd, &object) || !e.readUint(&cur, cpEnd, &gen) ||
			gen != 0 || !e.matchToken(&cur, cpEnd, tokR) {
			return false
		}
		if e.sameName(start, length, nameAt, nameLength) {
			*id = object
			return true
		}
	}
	return false
}

func (e *pdfEngine) parseCharproc(id, code uint32) bool {
	var at, end uint32
	if !e.streamRange(id, &at, &end) {
		return false
	}
	var number int32
	for i := 0; i < 6; i++ {
		if !e.readInt(&at, end, &number) {
			return false
		}
	}
	if !e.matchToken(&at, end, tokD1) {
		return false
	}
	for {
		e.skipWs(&at, end)
		if at == end {
			return true
		}
		var x, y, w, h int32
		if !e.readInt(&at, end, &x) || !e.readInt(&at, end, &y) ||
			!e.readInt(&at, end, &w) || !e.readInt(&at, end, &h) ||
			!e.matchToken(&at, end, tokRe) || !e.matchToken(&at, end, tokF) {
			return false
		}
		if x < 0 || x > 4 || y < 0 || y > 6 || w != 1 || h != 1 {
			return false
		}
		e.glyphRows[code][6-uint32(y)] |= byte(1 << uint(4-x))
	}
}

func (e *pdfEngine) parseFont(id uint32) bool {
	var s, end, tu uint32
	if !e.objectRange(id, &s, &end) ||
		!e.objectHas(id, tokType, tokFont) ||
		!e.objectHas(id, tokSubtype, tokType3) ||
		e.findRange(s, end, tokFontMatrix) == notFound ||
		!e.refAfter(s, end, tokToUnicode, &tu) ||
		!e.parseToUnicode(tu) {
		return false
	}
	cp := e.findKey(s, end, tokCharProcs)
	if cp == notFound {
		return false
	}
	cp = e.findRange(cp, end, tokLS)
	if cp == notFound {
		return false
	}
	cpEnd := e.findRange(cp+2, end, tokRS)
	if cpEnd == notFound {
		return false
	}
	cp += 2
	differences := e.findKey(s, end, tokDifferences)
	if differences == notFound {
		return false
	}
	differences = e.findRange(differences, end, tokLB)
	if differences == notFound {
		return false
	}
	diffEnd := e.findRange(differences+1, end, tokRB)
	if diffEnd == notFound {
		return false
	}
	cur := differences + 1
	code := notFound
	for cur < diffEnd {
		e.skipWs(&cur, diffEnd)
		if cur >= diffEnd {
			break
		}
		if isDigit(e.input[cur]) {
			var cv uint32
			if !e.readUint(&cur, diffEnd, &cv) || cv > 255 {
				return false
			}
			code = cv
		} else if e.input[cur] == '/' {
			cur++
			name := cur
			for cur < diffEnd && !isDelimiter(e.input[cur]) {
				cur++
			}
			var proc uint32
			if code > 255 || !e.charprocRef(cp, cpEnd, name, cur-name, &proc) || !e.parseCharproc(proc, code) {
				return false
			}
			code++
		} else {
			return false
		}
	}
	var first, last uint32
	firstAt := e.findKey(s, end, tokFirstChar)
	lastAt := e.findKey(s, end, tokLastChar)
	if firstAt == notFound || lastAt == notFound {
		return false
	}
	firstAt += 10
	lastAt += 9
	if !e.readUint(&firstAt, end, &first) || !e.readUint(&lastAt, end, &last) ||
		first > last || last > 255 {
		return false
	}
	widths := e.findKey(s, end, tokWidths)
	if widths != notFound {
		widths = e.findRange(widths, end, tokLB)
	}
	if widths == notFound {
		return false
	}
	wcur := widths + 1
	for c := first; c <= last; c++ {
		if !e.readUint(&wcur, end, &e.glyphWidths[c]) {
			return false
		}
	}
	e.skipWs(&wcur, end)
	return wcur < end && e.input[wcur] == ']'
}

func (e *pdfEngine) parseContent(id, page uint32) bool {
	var at, end uint32
	if !e.streamRange(id, &at, &end) || !e.matchToken(&at, end, tokBT) {
		return false
	}
	e.skipWs(&at, end)
	if at >= end || e.input[at] != '/' {
		return false
	}
	at++
	if !e.matchToken(&at, end, tokF1) ||
		!e.readUint(&at, end, &e.pageFontSize[page]) || !e.matchToken(&at, end, tokTf) ||
		!e.readUint(&at, end, &e.pageX[page]) || !e.readUint(&at, end, &e.pageY[page]) ||
		!e.matchToken(&at, end, tokTd) {
		return false
	}
	e.skipWs(&at, end)
	if at >= end || e.input[at] != '(' {
		return false
	}
	at++
	var length uint32
	for at < end && e.input[at] != ')' {
		code := e.input[at]
		at++
		if code == '\\' {
			if at >= end {
				return false
			}
			code = e.input[at]
			at++
		}
		if length >= textCapacity || e.unicodeValid[code] == 0 {
			return false
		}
		e.pageCodes[page][length] = code
		e.pageText[page][length] = e.unicodeMap[code]
		length++
	}
	if at >= end || e.input[at] != ')' {
		return false
	}
	at++
	if !e.matchToken(&at, end, tokTj) || !e.matchToken(&at, end, tokET) {
		return false
	}
	e.skipWs(&at, end)
	if at != end {
		return false
	}
	e.pageLengths[page] = length
	return true
}

func (e *pdfEngine) err(code uint32) uint32 {
	e.lastError = code
	return code
}

func (e *pdfEngine) parseBytes(length uint32) uint32 {
	e.lastError = 0
	e.inputLength = length
	e.hits = 0
	e.counters = [9]uint32{}
	e.objectOffsets = [objectCapacity]uint32{}
	e.objectEnds = [objectCapacity]uint32{}
	e.unicodeMap = [256]byte{}
	e.unicodeValid = [256]byte{}
	e.glyphWidths = [256]uint32{}
	e.glyphRows = [256][7]byte{}

	if length < 128 || length > inputCapacity || !e.literalAt(0, length, tokPdfHeader) {
		return e.err(1)
	}
	var sx0 uint32
	if length > 64 {
		sx0 = length - 64
	}
	sx := e.findRange(sx0, length, tokStartxref)
	if sx == notFound {
		return e.err(2)
	}
	sx += 9
	var xref uint32
	if !e.readUint(&sx, length, &xref) || xref >= length || !e.literalAt(xref, length, tokXref) {
		return e.err(3)
	}
	at := xref + 4
	var first, size uint32
	if !e.readUint(&at, length, &first) || first != 0 ||
		!e.readUint(&at, length, &size) || size < 2 || size > objectCapacity {
		return e.err(4)
	}
	e.objectCount = size - 1
	for id := uint32(0); id < size; id++ {
		var offset, generation uint32
		if !e.readUint(&at, length, &offset) || !e.readUint(&at, length, &generation) {
			return e.err(5)
		}
		e.skipWs(&at, length)
		if at >= length {
			return e.err(5)
		}
		state := e.input[at]
		at++
		for at < length && e.input[at] != '\n' {
			at++
		}
		if at < length {
			at++
		}
		if id == 0 {
			if state != 'f' || generation != 65535 {
				return e.err(6)
			}
		} else {
			if state != 'n' || generation != 0 || offset == 0 || offset >= xref {
				return e.err(7)
			}
			e.objectOffsets[id] = offset
		}
	}
	if !e.literalAt(at, length, tokTrailer) {
		return e.err(8)
	}
	trailerEnd := e.findRange(at, length, tokStartxref)
	if trailerEnd == notFound {
		return e.err(9)
	}
	sizeKey := e.findKey(at, trailerEnd, tokSize)
	rootKey := e.findKey(at, trailerEnd, tokRoot)
	if sizeKey == notFound || rootKey == notFound {
		return e.err(9)
	}
	sizeKey += 5
	rootKey += 5
	var trailerSize, root, rootGen uint32
	if !e.readUint(&sizeKey, trailerEnd, &trailerSize) || trailerSize != size ||
		!e.readUint(&rootKey, trailerEnd, &root) || !e.readUint(&rootKey, trailerEnd, &rootGen) ||
		rootGen != 0 || !e.matchToken(&rootKey, trailerEnd, tokR) || root == 0 || root >= size {
		return e.err(10)
	}
	for id := uint32(1); id < size; id++ {
		p := e.objectOffsets[id]
		var foundID, generation uint32
		if !e.readUint(&p, xref, &foundID) || foundID != id ||
			!e.readUint(&p, xref, &generation) || generation != 0 || !e.matchToken(&p, xref, tokObj) {
			return e.err(11)
		}
		next := xref
		if id+1 < size {
			next = e.objectOffsets[id+1]
		}
		closeAt := e.findRange(p, next, tokEndobj)
		if closeAt == notFound {
			return e.err(12)
		}
		e.objectOffsets[id] = p
		e.objectEnds[id] = closeAt
	}
	var rs, re, pagesRoot uint32
	if !e.objectRange(root, &rs, &re) || !e.objectHas(root, tokType, tokCatalog) ||
		!e.refAfter(rs, re, tokPages, &pagesRoot) {
		return e.err(13)
	}
	var ps, pe, count uint32
	if !e.objectRange(pagesRoot, &ps, &pe) || !e.objectHas(pagesRoot, tokType, tokPages) {
		return e.err(14)
	}
	countAt := e.findKey(ps, pe, tokCount)
	kids := e.findKey(ps, pe, tokKids)
	if countAt == notFound || kids == notFound {
		return e.err(15)
	}
	countAt += 6
	if !e.readUint(&countAt, pe, &count) || count == 0 || count > pageCapacity {
		return e.err(16)
	}
	kids = e.findRange(kids, pe, tokLB)
	if kids == notFound {
		return e.err(17)
	}
	kids++
	var sharedFont uint32
	for page := uint32(0); page < count; page++ {
		var pageID, generation uint32
		if !e.readUint(&kids, pe, &pageID) || !e.readUint(&kids, pe, &generation) ||
			generation != 0 || !e.matchToken(&kids, pe, tokR) {
			return e.err(18)
		}
		var ps2, pe2, parent, contents, font, rs2, re2, fs2, fe2 uint32
		if !e.objectRange(pageID, &ps2, &pe2) || !e.objectHas(pageID, tokType, tokPage) ||
			!e.refAfter(ps2, pe2, tokParent, &parent) || parent != pagesRoot ||
			e.findRange(ps2, pe2, tokMediaBox) == notFound ||
			!e.dictionaryAfter(ps2, pe2, tokResources, &rs2, &re2) ||
			!e.dictionaryAfter(rs2, re2, tokFont, &fs2, &fe2) ||
			!e.directRefAfter(fs2, fe2, tokSlashF1, &font) ||
			!e.refAfter(ps2, pe2, tokContents, &contents) {
			return e.err(19)
		}
		if page == 0 {
			sharedFont = font
			if !e.parseFont(font) {
				return e.err(20)
			}
		} else if font != sharedFont {
			return e.err(21)
		}
		if !e.parseContent(contents, page) {
			return e.err(22)
		}
	}
	e.skipWs(&kids, pe)
	if kids >= pe || e.input[kids] != ']' {
		return e.err(23)
	}
	var glyphs, comparisons uint32
	for page := uint32(0); page < count; page++ {
		found := false
		plen := e.pageLengths[page]
		for i := uint32(0); i+6 <= plen; i++ {
			comparisons++
			if e.pageText[page][i] == 'N' && e.pageText[page][i+1] == 'E' && e.pageText[page][i+2] == 'E' &&
				e.pageText[page][i+3] == 'D' && e.pageText[page][i+4] == 'L' && e.pageText[page][i+5] == 'E' {
				found = true
			}
		}
		if found {
			e.hitPages[e.hits] = page + 1
			e.hits++
		}
		glyphs += plen
	}
	e.counters[0] = e.objectCount
	e.counters[1] = count
	e.counters[2] = glyphs
	e.counters[3] = comparisons
	e.counters[4] = 0
	e.counters[5] = pdfWidth
	e.counters[6] = pdfHeight
	e.counters[7] = 1
	e.counters[8] = rgbaBytes
	return 0
}

func rasterPageAllowed(page uint32) bool {
	return page == 1 || page == 25 || page == 50 || page == 75 || page == 100
}

func (e *pdfEngine) renderPageBytes(page uint32) bool {
	if !rasterPageAllowed(page) || page > e.counters[1] {
		e.lastError = 24
		return false
	}
	for i := range e.rgba {
		e.rgba[i] = 255
	}
	index := page - 1
	if e.pageFontSize[index] != 16 {
		e.lastError = 25
		return false
	}
	x := e.pageX[index] * 2
	for g := uint32(0); g < e.pageLengths[index]; g++ {
		code := e.pageCodes[index][g]
		if e.unicodeValid[code] == 0 || e.glyphWidths[code] == 0 {
			e.lastError = 26
			return false
		}
		for row := uint32(0); row < 7; row++ {
			for col := uint32(0); col < 5; col++ {
				if ((e.glyphRows[code][row] >> (4 - col)) & 1) != 0 {
					left := x + col*4
					top := pdfHeight - e.pageY[index]*2 - 28 + row*4
					if left+4 >= pdfWidth || top+4 >= pdfHeight {
						e.lastError = 27
						return false
					}
					for dy := uint32(0); dy <= 4; dy++ {
						for dx := uint32(0); dx <= 4; dx++ {
							out := ((top+dy)*pdfWidth + left + dx) * 4
							e.rgba[out] = 0
							e.rgba[out+1] = 0
							e.rgba[out+2] = 0
						}
					}
				}
			}
		}
		x += e.glyphWidths[code] * 4
	}
	e.counters[4]++
	return true
}

func makeJSUint32Array(src []uint32) js.Value {
	arr := uint32ArrayCtor.New(len(src))
	if len(src) > 0 {
		u8 := uint8ArrayCtor.New(arr.Get("buffer"), arr.Get("byteOffset"), arr.Get("byteLength"))
		srcBytes := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
		js.CopyBytesToJS(u8, srcBytes)
	}
	return arr
}

var (
	globalEngine = &pdfEngine{}
	stagedLength uint32
)

func stageParse(_ js.Value, args []js.Value) any {
	u8 := asUint8Array(args[0])
	byteLen := u8.Get("byteLength").Int()
	stagedLength = uint32(byteLen)
	if byteLen > 0 && byteLen <= inputCapacity {
		js.CopyBytesToGo(globalEngine.input[:byteLen], u8)
	}
	return nil
}

//go:wasmexport parse_staged
func parseStaged() uint32 {
	if stagedLength > inputCapacity {
		globalEngine.lastError = 1
		globalEngine.inputLength = stagedLength
		globalEngine.hits = 0
		globalEngine.counters = [9]uint32{}
		return 1
	}
	return globalEngine.parseBytes(stagedLength)
}

func main() {
	engine := globalEngine
	done := make(chan struct{})
	var closeOnce sync.Once

	stageFn := js.FuncOf(stageParse)
	parseFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageParse(this, args)
		return int(parseStaged())
	})
	defer stageFn.Release()
	defer parseFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_parse", stageFn)
	obj.Set("parse", parseFn)
	obj.Set("pageCount", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		return engine.counters[1]
	}))
	obj.Set("hits", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		return makeJSUint32Array(engine.hitPages[:engine.hits])
	}))
	obj.Set("counters", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		return makeJSUint32Array(engine.counters[:])
	}))
	obj.Set("text", js.FuncOf(func(_ js.Value, args []js.Value) any {
		page := args[0].Int()
		if page < 0 || page >= pageCapacity {
			return ""
		}
		return string(engine.pageText[page][:engine.pageLengths[page]])
	}))
	obj.Set("renderPage", js.FuncOf(func(_ js.Value, args []js.Value) any {
		page := uint32(args[0].Int())
		if !engine.renderPageBytes(page) {
			return arrayBufferCtor.New(0)
		}
		ab := arrayBufferCtor.New(rgbaBytes)
		u8 := uint8ArrayCtor.New(ab)
		js.CopyBytesToJS(u8, engine.rgba[:])
		return ab
	}))
	obj.Set("lastError", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		return int(engine.lastError)
	}))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
