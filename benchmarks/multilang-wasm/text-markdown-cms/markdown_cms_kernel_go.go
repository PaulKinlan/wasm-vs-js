// text-markdown-cms Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror of
// markdown_cms_kernel.dart / markdown_cms_kernel.c.
//
// Parses the frozen 10,978,068-byte 500-document Markdown corpus ('MCF1' +
// framed documents), transforms + sanitizes AST nodes against the URL and raw
// HTML allowlists, renders TOC-first canonical HTML into an output buffer, and
// computes the FNV-1a digest over the 11,057,325-byte output stream
// (oracle 0xe5a7f519).

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	fixtureMagic = 0x3146434d // "MCF1" LE
	documents    = 500
	recordFields = 6
	maxRecords   = 4096
	maxInput     = 40960
	maxOutput    = 12 * 1024 * 1024

	tH1        = 1
	tH2        = 2
	tParagraph = 3
	tLink      = 4
	tFigure    = 5
	tRaw       = 6
)

var (
	uint8ArrayCtor = js.Global().Get("Uint8Array")

	entAmp     = []byte("&amp;")
	entLt      = []byte("&lt;")
	entGt      = []byte("&gt;")
	entQuot    = []byte("&quot;")
	litSection = []byte("section")

	urlImgPrefix = []byte("https://images.example.test/")
	urlPrefixA   = []byte("https://example.test/")
	urlPrefixB   = []byte("https://docs.example.test/")

	litNavOpen      = []byte(`<nav aria-label="Table of contents"><ol>`)
	litLiOpen       = []byte(`<li><a href="#`)
	litCloseQuoteGt = []byte(`">`)
	litLiClose      = []byte(`</a></li>`)
	litNavClose     = []byte(`</ol></nav>`)
	litH1Open       = []byte(`<h1 id="`)
	litH1Close      = []byte(`</h1>`)
	litH2Open       = []byte(`<h2 id="`)
	litH2Close      = []byte(`</h2>`)
	litPOpen        = []byte(`<p>`)
	litPClose       = []byte(`</p>`)
	litLinkOpen     = []byte(`<p><a href="`)
	litLinkClose    = []byte(`</a></p>`)
	litFigOpen      = []byte(`<figure><img src="`)
	litFigAlt       = []byte(`" alt="`)
	litFigClose     = []byte(`"></figure>`)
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

type markdownCmsKernel struct {
	out     []byte
	ast     [maxRecords * recordFields]int
	fixture []byte
	outAt   int

	headings   int
	links      int
	figures    int
	transforms int
	sanitizer  int
	rejected   int
}

func newMarkdownCmsKernel() *markdownCmsKernel {
	return &markdownCmsKernel{
		out: make([]byte, maxOutput),
	}
}

func (k *markdownCmsKernel) readU32Le(off int) uint32 {
	f := k.fixture
	return uint32(f[off]) |
		(uint32(f[off+1]) << 8) |
		(uint32(f[off+2]) << 16) |
		(uint32(f[off+3]) << 24)
}

func (k *markdownCmsKernel) outByteRaw(v byte) {
	k.out[k.outAt] = v
	k.outAt++
}

func (k *markdownCmsKernel) outBytes(p []byte) {
	copy(k.out[k.outAt:], p)
	k.outAt += len(p)
}

func (k *markdownCmsKernel) outFixtureRange(off, n int) {
	copy(k.out[k.outAt:], k.fixture[off:off+n])
	k.outAt += n
}

func isAlnumAscii(c byte) bool {
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)
}

func toLowerAscii(c byte) byte {
	if c >= 65 && c <= 90 {
		return c + 32
	}
	return c
}

func utf8Len(c byte) int {
	if c < 0x80 {
		return 1
	}
	if (c & 0xe0) == 0xc0 {
		return 2
	}
	if (c & 0xf0) == 0xe0 {
		return 3
	}
	if (c & 0xf8) == 0xf0 {
		return 4
	}
	return 1
}

func (k *markdownCmsKernel) writeEscaped(off, n int) {
	f := k.fixture
	for i := 0; i < n; i++ {
		c := f[off+i]
		if c == 38 {
			k.outBytes(entAmp)
		} else if c == 60 {
			k.outBytes(entLt)
		} else if c == 62 {
			k.outBytes(entGt)
		} else if c == 34 {
			k.outBytes(entQuot)
		} else {
			k.outByteRaw(c)
		}
	}
}

func (k *markdownCmsKernel) writeSlug(off, n int) {
	f := k.fixture
	startAt := k.outAt
	dash := false
	i := 0
	for i < n {
		c := f[off+i]
		if c < 0x80 {
			if isAlnumAscii(c) {
				k.outByteRaw(toLowerAscii(c))
				dash = false
			} else if k.outAt > startAt && !dash {
				k.outByteRaw(45) // '-'
				dash = true
			}
			i++
		} else {
			if k.outAt > startAt && !dash {
				k.outByteRaw(45)
				dash = true
			}
			i += utf8Len(c)
		}
	}
	if k.outAt > startAt && k.out[k.outAt-1] == 45 {
		k.outAt--
	}
	if k.outAt == startAt {
		k.outBytes(litSection)
	}
}

func (k *markdownCmsKernel) allowedRaw(off, n int) bool {
	f := k.fixture
	// <em>...</em>
	if n >= 9 &&
		f[off] == 60 &&
		f[off+1] == 101 &&
		f[off+2] == 109 &&
		f[off+3] == 62 &&
		f[off+n-5] == 60 &&
		f[off+n-4] == 47 &&
		f[off+n-3] == 101 &&
		f[off+n-2] == 109 &&
		f[off+n-1] == 62 {
		for i := 4; i < n-5; i++ {
			c := f[off+i]
			if c == 60 || c == 62 {
				return false
			}
		}
		return true
	}
	// <strong>...</strong>
	if n >= 17 &&
		f[off] == 60 &&
		f[off+1] == 115 &&
		f[off+2] == 116 &&
		f[off+3] == 114 &&
		f[off+4] == 111 &&
		f[off+5] == 110 &&
		f[off+6] == 103 &&
		f[off+7] == 62 &&
		f[off+n-9] == 60 &&
		f[off+n-8] == 47 &&
		f[off+n-7] == 115 &&
		f[off+n-6] == 116 &&
		f[off+n-5] == 114 &&
		f[off+n-4] == 111 &&
		f[off+n-3] == 110 &&
		f[off+n-2] == 103 &&
		f[off+n-1] == 62 {
		for i := 8; i < n-9; i++ {
			c := f[off+i]
			if c == 60 || c == 62 {
				return false
			}
		}
		return true
	}
	return false
}

func (k *markdownCmsKernel) hasPrefix(off, n int, prefix []byte) bool {
	plen := len(prefix)
	if n < plen {
		return false
	}
	f := k.fixture
	for i := 0; i < plen; i++ {
		if f[off+i] != prefix[i] {
			return false
		}
	}
	return true
}

func (k *markdownCmsKernel) safeUrl(off, n int, image bool) bool {
	f := k.fixture
	for i := 0; i < n; i++ {
		c := f[off+i]
		if c <= 32 || c >= 127 || c == 34 || c == 39 || c == 60 || c == 62 || c == 92 {
			return false
		}
	}
	if image {
		return k.hasPrefix(off, n, urlImgPrefix)
	}
	return k.hasPrefix(off, n, urlPrefixA) || k.hasPrefix(off, n, urlPrefixB)
}

func (k *markdownCmsKernel) parseMarkdown(docOff, docLen int) int {
	if docLen > maxInput {
		return -1
	}
	f := k.fixture
	nodeCount := 0
	nonEmpty := 0
	start := 0
	for end := 0; end <= docLen; end++ {
		if end != docLen && f[docOff+end] != 10 {
			continue
		}
		if end == start {
			start = end + 1
			continue
		}
		nonEmpty++
		if nonEmpty > maxRecords {
			return -2
		}

		typ := tParagraph
		textStart := start
		textLength := end - start
		urlStart := 0
		urlLength := 0
		s0 := f[docOff+start]
		var s1, s2 byte
		if start+1 < end {
			s1 = f[docOff+start+1]
		}
		if start+2 < end {
			s2 = f[docOff+start+2]
		}

		if textLength >= 3 && s0 == 35 && s1 == 32 {
			typ = tH1
			textStart = start + 2
			textLength -= 2
		} else if textLength >= 4 && s0 == 35 && s1 == 35 && s2 == 32 {
			typ = tH2
			textStart = start + 3
			textLength -= 3
		} else if s0 == 60 {
			typ = tRaw
		} else if s0 == 91 || (textLength >= 5 && s0 == 33 && s1 == 91) {
			image := s0 == 33
			cursor := start
			if image {
				cursor++
			}
			candidateTextStart := cursor + 1
			closeIdx := 0
			for ; cursor+2 < end; cursor++ {
				if f[docOff+cursor] == 93 && f[docOff+cursor+1] == 40 {
					closeIdx = cursor
					break
				}
			}
			if closeIdx != 0 && f[docOff+end-1] == 41 {
				if image {
					typ = tFigure
				} else {
					typ = tLink
				}
				textStart = candidateTextStart
				textLength = closeIdx - candidateTextStart
				urlStart = closeIdx + 2
				urlLength = end - urlStart - 1
			}
		}

		base := nodeCount * recordFields
		k.ast[base] = typ
		k.ast[base+1] = docOff + textStart
		k.ast[base+2] = textLength
		if urlStart != 0 {
			k.ast[base+3] = docOff + urlStart
		} else {
			k.ast[base+3] = 0
		}
		k.ast[base+4] = urlLength
		k.ast[base+5] = 0
		nodeCount++
		start = end + 1
	}
	return nodeCount
}

func (k *markdownCmsKernel) transformAst(nodeCount int) {
	headings := 0
	links := 0
	figures := 0
	transforms := 0
	sanitizer := 0
	rejected := 0
	for i := 0; i < nodeCount; i++ {
		base := i * recordFields
		typ := k.ast[base]
		if typ == tH1 || typ == tH2 {
			headings++
			transforms++
			k.ast[base+5] = 1
		} else if typ == tLink || typ == tFigure {
			if typ == tLink {
				links++
			} else {
				figures++
			}
			transforms++
			sanitizer++
			ok := k.safeUrl(k.ast[base+3], k.ast[base+4], typ == tFigure)
			if ok {
				k.ast[base+5] = 1
			} else {
				k.ast[base+5] = 0
				rejected++
			}
		} else if typ == tRaw {
			sanitizer++
			ok := k.allowedRaw(k.ast[base+1], k.ast[base+2])
			if ok {
				k.ast[base+5] = 1
			} else {
				k.ast[base+5] = 0
				rejected++
			}
		} else {
			k.ast[base+5] = 1
		}
	}
	k.headings = headings
	k.links = links
	k.figures = figures
	k.transforms = transforms
	k.sanitizer = sanitizer
	k.rejected = rejected
}

func (k *markdownCmsKernel) renderAst(nodeCount, headings int) {
	if headings != 0 {
		k.outBytes(litNavOpen)
		for i := 0; i < nodeCount; i++ {
			base := i * recordFields
			typ := k.ast[base]
			if typ == tH1 || typ == tH2 {
				tOff := k.ast[base+1]
				tLen := k.ast[base+2]
				k.outBytes(litLiOpen)
				k.writeSlug(tOff, tLen)
				k.outBytes(litCloseQuoteGt)
				k.writeEscaped(tOff, tLen)
				k.outBytes(litLiClose)
			}
		}
		k.outBytes(litNavClose)
	}
	for i := 0; i < nodeCount; i++ {
		base := i * recordFields
		typ := k.ast[base]
		flag := k.ast[base+5]
		tOff := k.ast[base+1]
		tLen := k.ast[base+2]
		if typ == tH1 {
			k.outBytes(litH1Open)
			k.writeSlug(tOff, tLen)
			k.outBytes(litCloseQuoteGt)
			k.writeEscaped(tOff, tLen)
			k.outBytes(litH1Close)
		} else if typ == tH2 {
			k.outBytes(litH2Open)
			k.writeSlug(tOff, tLen)
			k.outBytes(litCloseQuoteGt)
			k.writeEscaped(tOff, tLen)
			k.outBytes(litH2Close)
		} else if typ == tParagraph {
			k.outBytes(litPOpen)
			k.writeEscaped(tOff, tLen)
			k.outBytes(litPClose)
		} else if typ == tLink && flag != 0 {
			k.outBytes(litLinkOpen)
			k.writeEscaped(k.ast[base+3], k.ast[base+4])
			k.outBytes(litCloseQuoteGt)
			k.writeEscaped(tOff, tLen)
			k.outBytes(litLinkClose)
		} else if typ == tFigure && flag != 0 {
			k.outBytes(litFigOpen)
			k.writeEscaped(k.ast[base+3], k.ast[base+4])
			k.outBytes(litFigAlt)
			k.writeEscaped(tOff, tLen)
			k.outBytes(litFigClose)
		} else if typ == tRaw && flag != 0 {
			k.outFixtureRange(tOff, tLen)
		}
	}
}

var (
	mdKernel         *markdownCmsKernel
	stagedFixtureLen int
	stagedMdResults  [10]uint32
)

func (k *markdownCmsKernel) stageMarkdownCmsRender(
	fixtureJs js.Value,
	_ js.Value,
	fixtureLen int,
) {
	stagedFixtureLen = fixtureLen
	if fixtureLen > 0 {
		if cap(k.fixture) < fixtureLen {
			k.fixture = make([]byte, fixtureLen)
		} else {
			k.fixture = k.fixture[:fixtureLen]
		}
		js.CopyBytesToGo(k.fixture, fixtureJs)
	}
}

//go:wasmexport markdown_cms_render_staged
func markdownCmsRenderStagedExport() int32 {
	return int32(mdKernel.markdownCmsRenderStaged())
}

func (k *markdownCmsKernel) markdownCmsRenderStaged() int {
	fixtureLen := stagedFixtureLen
	if fixtureLen < 8 {
		return -1
	}

	k.outAt = 0
	if k.readU32Le(0) != fixtureMagic {
		return -2
	}
	if k.readU32Le(4) != documents {
		return -3
	}

	cur := 8
	cDocs := 0
	cInputBytes := 0
	cTokens := 0
	cAstNodes := 0
	cTransforms := 0
	cSanitizer := 0
	cRejected := 0

	for d := 0; d < documents; d++ {
		if cur+4 > fixtureLen {
			return -4
		}
		docLen := int(k.readU32Le(cur))
		cur += 4
		if cur+docLen > fixtureLen {
			return -5
		}
		nodeCount := k.parseMarkdown(cur, docLen)
		if nodeCount < 0 {
			return -6
		}
		k.transformAst(nodeCount)
		k.renderAst(nodeCount, k.headings)
		cDocs++
		cInputBytes += docLen
		cTokens += nodeCount
		extraHeadings := 0
		if k.headings != 0 {
			extraHeadings = 2
		}
		cAstNodes += nodeCount + k.headings*2 + extraHeadings + k.links + k.figures
		cTransforms += k.transforms
		cSanitizer += k.sanitizer
		cRejected += k.rejected
		cur += docLen
	}
	if cur != fixtureLen {
		return -7
	}

	var fnv uint32 = 0x811c9dc5
	out := k.out[:k.outAt]
	for i := 0; i < len(out); i++ {
		fnv = (fnv ^ uint32(out[i])) * 0x01000193
	}

	stagedMdResults = [10]uint32{
		uint32(cDocs),
		uint32(cInputBytes),
		uint32(cTokens),
		uint32(cAstNodes),
		uint32(cTransforms),
		uint32(cSanitizer),
		uint32(k.outAt),
		uint32(cRejected),
		fnv,
		0,
	}
	return 0
}

func (k *markdownCmsKernel) readMarkdownCmsRenderOut(resultsJs js.Value) {
	copyU32ToJS(resultsJs, stagedMdResults[:])
}

func (k *markdownCmsKernel) markdownCmsRender(
	fixtureJs js.Value,
	resultsJs js.Value,
	fixtureLen int,
) int {
	k.stageMarkdownCmsRender(fixtureJs, resultsJs, fixtureLen)
	ret := k.markdownCmsRenderStaged()
	if ret == 0 {
		k.readMarkdownCmsRenderOut(resultsJs)
	}
	return ret
}

func main() {
	done := make(chan struct{})
	disposed := false
	mdKernel = newMarkdownCmsKernel()
	kernel := mdKernel

	obj := js.Global().Get("Object").New()
	obj.Set("stage_markdown_cms_render", js.FuncOf(func(this js.Value, args []js.Value) any {
		kernel.stageMarkdownCmsRender(args[0], args[1], args[2].Int())
		return nil
	}))
	obj.Set("read_markdown_cms_render_out", js.FuncOf(func(this js.Value, args []js.Value) any {
		kernel.readMarkdownCmsRenderOut(args[0])
		return nil
	}))
	obj.Set("markdown_cms_render", js.FuncOf(func(this js.Value, args []js.Value) any {
		return kernel.markdownCmsRender(args[0], args[1], args[2].Int())
	}))
	obj.Set("__dispose", js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
