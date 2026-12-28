// HTTP/2, HPACK, QUIC, and QPACK state-machine Go / Wasm (GOOS=js GOARCH=wasm)
// Track A kernel — exact mirror of http2_quic_kernel.c and http2_quic_kernel.dart.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	stateWords = 64
	pendingCap = 1024

	sSchema          = 0
	sRecords         = 1
	sBytes           = 2
	sH2Frames        = 3
	sH2Settings      = 4
	sH2Headers       = 5
	sH2Cont          = 6
	sH2Data          = 7
	sH2WindowUpdate  = 8
	sH2Rst           = 9
	sHpackStatic     = 10
	sHpackInserts    = 11
	sHpackHits       = 12
	sHpackBytes      = 13
	sH2Open          = 14
	sH2Closed        = 15
	sH2DataBytes     = 16
	sH2Window        = 17
	sQuicFrames      = 18
	sQuicStream      = 19
	sQuicAck         = 20
	sQuicMaxData     = 21
	sQuicReset       = 22
	sQuicClose       = 23
	sQpackCap        = 24
	sQpackInserts    = 25
	sQpackDups       = 26
	sQpackBytes      = 27
	sQuicStreamBytes = 28
	sQuicMaxValue    = 29
	sEvents          = 30
	sErrors          = 31
	sEventBase       = 32
)

type http2QuicState struct {
	u8Ctor  js.Value
	pending [pendingCap]byte
	result  [stateWords]uint32
	pos     int
	val     uint32
	pn      int
}

var (
	// The parser state the entry points work on, as the statics of
	// http2_quic_kernel.c.
	parser http2QuicState

	// The staged input.
	http2QuicInput []byte
)

func (s *http2QuicState) asUint8View(v js.Value) js.Value {
	return s.u8Ctor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func pushEvent(o *[stateWords]uint32, code uint32) {
	i := o[sEvents]
	o[sEvents] = i + 1
	if i < 32 {
		o[sEventBase+i] = code
	}
}

func fail(o *[stateWords]uint32, code uint32) {
	o[sErrors]++
	pushEvent(o, 0x8000|code)
}

func (s *http2QuicState) readPrefixed(b []byte, end int, prefix uint) bool {
	p := s.pos
	if p >= end {
		return false
	}
	mask := uint32((1 << prefix) - 1)
	val := uint32(b[p]) & mask
	p++
	if val < mask {
		s.pos = p
		s.val = val
		return true
	}
	shift := uint(0)
	for p < end && shift <= 28 {
		x := uint32(b[p])
		p++
		val += (x & 127) << shift
		if (x & 128) == 0 {
			s.pos = p
			s.val = val
			return true
		}
		shift += 7
	}
	s.pos = p
	return false
}

func (s *http2QuicState) readQvar(b []byte, end int) bool {
	p := s.pos
	if p >= end {
		return false
	}
	f := b[p]
	count := 1 << (f >> 6)
	if count > 4 || p+count > end {
		return false
	}
	val := uint32(f & 63)
	p++
	for i := 1; i < count; i++ {
		val = (val << 8) | uint32(b[p])
		p++
	}
	s.pos = p
	s.val = val
	return true
}

func (s *http2QuicState) parseHpack(b []byte, end int, o *[stateWords]uint32) {
	saved := s.pos
	s.pos = 0
	for s.pos < end {
		first := b[s.pos]
		if (first & 128) != 0 {
			if !s.readPrefixed(b, end, 7) || s.val == 0 {
				fail(o, 11)
				s.pos = saved
				return
			}
			idx := s.val
			if idx <= 61 {
				o[sHpackStatic]++
			} else if idx <= 61+o[sHpackInserts] {
				o[sHpackHits]++
			} else {
				fail(o, 12)
			}
			pushEvent(o, 0x1100|(idx&255))
			continue
		}
		if (first & 64) != 0 {
			if !s.readPrefixed(b, end, 6) {
				fail(o, 13)
				s.pos = saved
				return
			}
			ni := s.val
			nl := uint32(0)
			if ni == 0 {
				if !s.readPrefixed(b, end, 7) {
					fail(o, 14)
					s.pos = saved
					return
				}
				nl = s.val
				if nl > uint32(end-s.pos) {
					fail(o, 15)
					s.pos = saved
					return
				}
				s.pos += int(nl)
			} else if ni <= 61 {
				o[sHpackStatic]++
			}
			if !s.readPrefixed(b, end, 7) {
				fail(o, 16)
				s.pos = saved
				return
			}
			vl := s.val
			if vl > uint32(end-s.pos) {
				fail(o, 17)
				s.pos = saved
				return
			}
			s.pos += int(vl)
			o[sHpackInserts]++
			o[sHpackBytes] += nl + vl + 32
			pushEvent(o, 0x1200|(o[sHpackInserts]&255))
			continue
		}
		fail(o, 18)
		s.pos = saved
		return
	}
	s.pos = saved
}

func (s *http2QuicState) parseH2(b []byte, start, end int, o *[stateWords]uint32) {
	p := start
	for p < end {
		if p+9 > end {
			fail(o, 1)
			return
		}
		length := (int(b[p]) << 16) | (int(b[p+1]) << 8) | int(b[p+2])
		ftype := b[p+3]
		flags := b[p+4]
		stream := ((uint32(b[p+5]) << 24) |
			(uint32(b[p+6]) << 16) |
			(uint32(b[p+7]) << 8) |
			uint32(b[p+8])) & 0x7fffffff
		p += 9
		if p+length > end {
			fail(o, 2)
			return
		}
		payloadOff := p
		p += length
		o[sH2Frames]++
		if ftype == 4 {
			if stream != 0 || (length%6) != 0 {
				fail(o, 3)
			} else {
				o[sH2Settings]++
			}
			pushEvent(o, 0x0104)
		} else if ftype == 1 {
			if stream == 0 {
				fail(o, 4)
			}
			o[sH2Headers]++
			o[sH2Open] = stream
			s.pn = 0
			for i := 0; i < length && s.pn < pendingCap; i++ {
				s.pending[s.pn] = b[payloadOff+i]
				s.pn++
			}
			if (flags & 4) != 0 {
				s.parseHpack(s.pending[:], s.pn, o)
				s.pn = 0
			}
			pushEvent(o, 0x0101)
		} else if ftype == 9 {
			o[sH2Cont]++
			if s.pn == 0 || stream != o[sH2Open] {
				fail(o, 5)
			}
			for i := 0; i < length && s.pn < pendingCap; i++ {
				s.pending[s.pn] = b[payloadOff+i]
				s.pn++
			}
			if (flags & 4) != 0 {
				s.parseHpack(s.pending[:], s.pn, o)
				s.pn = 0
			}
			pushEvent(o, 0x0109)
		} else if ftype == 0 {
			o[sH2Data]++
			o[sH2DataBytes] += uint32(length)
			if (flags & 1) != 0 {
				o[sH2Closed] = stream
			}
			pushEvent(o, 0x0100)
		} else if ftype == 8 {
			o[sH2WindowUpdate]++
			if length != 4 {
				fail(o, 6)
			} else {
				inc := ((uint32(b[payloadOff]) << 24) |
					(uint32(b[payloadOff+1]) << 16) |
					(uint32(b[payloadOff+2]) << 8) |
					uint32(b[payloadOff+3])) & 0x7fffffff
				o[sH2Window] += inc
			}
			pushEvent(o, 0x0108)
		} else if ftype == 3 {
			o[sH2Rst]++
			if length != 4 || stream == 0 {
				fail(o, 7)
			} else {
				o[sH2Closed] = stream
			}
			pushEvent(o, 0x0103)
		} else {
			fail(o, 8)
		}
	}
}

func (s *http2QuicState) parseQpack(b []byte, start, end int, o *[stateWords]uint32) {
	saved := s.pos
	s.pos = start
	for s.pos < end {
		first := b[s.pos]
		if (first & 0xe0) == 0x20 {
			if !s.readPrefixed(b, end, 5) {
				fail(o, 31)
				s.pos = saved
				return
			}
			o[sQpackCap] = s.val
			pushEvent(o, 0x2201)
		} else if (first & 0xc0) == 0x40 {
			if !s.readPrefixed(b, end, 5) {
				fail(o, 32)
				s.pos = saved
				return
			}
			nl := s.val
			if nl > uint32(end-s.pos) {
				fail(o, 33)
				s.pos = saved
				return
			}
			s.pos += int(nl)
			if !s.readPrefixed(b, end, 7) {
				fail(o, 34)
				s.pos = saved
				return
			}
			vl := s.val
			if vl > uint32(end-s.pos) {
				fail(o, 35)
				s.pos = saved
				return
			}
			s.pos += int(vl)
			o[sQpackInserts]++
			o[sQpackBytes] += nl + vl + 32
			pushEvent(o, 0x2202)
		} else if (first & 0xe0) == 0 {
			if !s.readPrefixed(b, end, 5) {
				fail(o, 36)
				s.pos = saved
				return
			}
			d := s.val
			if d >= o[sQpackInserts] {
				fail(o, 37)
			} else {
				o[sQpackDups]++
				o[sQpackBytes] <<= 1
			}
			pushEvent(o, 0x2203)
		} else {
			fail(o, 38)
			s.pos = saved
			return
		}
	}
	s.pos = saved
}

func (s *http2QuicState) parseQuic(b []byte, start, end int, o *[stateWords]uint32) {
	s.pos = start
	for s.pos < end {
		if !s.readQvar(b, end) {
			fail(o, 20)
			return
		}
		ftype := s.val
		o[sQuicFrames]++
		if (ftype & 0xf8) == 8 {
			if !s.readQvar(b, end) {
				fail(o, 21)
				return
			}
			stream := s.val
			if (ftype & 4) != 0 {
				if !s.readQvar(b, end) {
					fail(o, 22)
					return
				}
			}
			length := uint32(end - s.pos)
			if (ftype & 2) != 0 {
				if !s.readQvar(b, end) {
					fail(o, 23)
					return
				}
				length = s.val
			}
			if length > uint32(end-s.pos) {
				fail(o, 24)
				return
			}
			dataOff := s.pos
			s.pos += int(length)
			o[sQuicStream]++
			o[sQuicStreamBytes] += length
			if stream == 2 {
				s.parseQpack(b, dataOff, dataOff+int(length), o)
			}
			pushEvent(o, 0x0208|(ftype&7))
		} else if ftype == 2 {
			for i := 0; i < 4; i++ {
				if !s.readQvar(b, end) {
					fail(o, 25)
					return
				}
			}
			o[sQuicAck]++
			pushEvent(o, 0x0202)
		} else if ftype == 0x10 {
			if !s.readQvar(b, end) {
				fail(o, 26)
				return
			}
			o[sQuicMaxData]++
			o[sQuicMaxValue] = s.val
			pushEvent(o, 0x0210)
		} else if ftype == 4 {
			for i := 0; i < 3; i++ {
				if !s.readQvar(b, end) {
					fail(o, 27)
					return
				}
			}
			o[sQuicReset]++
			pushEvent(o, 0x0204)
		} else if ftype == 0x1c {
			for i := 0; i < 2; i++ {
				if !s.readQvar(b, end) {
					fail(o, 28)
					return
				}
			}
			if !s.readQvar(b, end) {
				fail(o, 29)
				return
			}
			rlen := s.val
			if rlen > uint32(end-s.pos) {
				fail(o, 30)
				return
			}
			s.pos += int(rlen)
			o[sQuicClose]++
			pushEvent(o, 0x021c)
		} else {
			fail(o, 39)
			return
		}
	}
}

// stageHttp2QuicState copies the input into Go memory. The harness calls it
// once, before timing, the way it writes the input into a linear-memory
// module. The result argument is not used: the state words are kept in the
// parser and read back with readHttp2QuicStateOut.
func stageHttp2QuicState(inputJs js.Value, inputLen int, _ js.Value) {
	if inputLen < 0 {
		inputLen = 0
	}
	if cap(http2QuicInput) < inputLen {
		http2QuicInput = make([]byte, inputLen)
	}
	http2QuicInput = http2QuicInput[:inputLen]
	if inputLen > 0 {
		js.CopyBytesToGo(http2QuicInput, inputJs)
	}
}

// http2QuicStateStaged is the timed entry point: the kernel on the staged
// input. It is a Wasm export, which the page calls directly, like a C export.
// A function published through js.FuncOf is dispatched through wasm_exec.js
// and the Go scheduler on every call; only the entry points that run once go
// that way. The kernel does not modify its input, so nothing is restored.
//
//go:wasmexport http2_quic_state_staged
func http2QuicStateStaged() uint32 {
	return parser.run(http2QuicInput)
}

// readHttp2QuicStateOut copies the state words of the last run to the caller,
// for the output check.
func readHttp2QuicStateOut(resultJs js.Value) {
	outBytes := unsafe.Slice((*byte)(unsafe.Pointer(&parser.result[0])), stateWords*4)
	js.CopyBytesToJS(parser.asUint8View(resultJs), outBytes)
}

// run is the kernel, a mirror of http2_quic_state in http2_quic_kernel.c: the
// slice is the input buffer and its length, and the state words are left in
// s.result.
func (s *http2QuicState) run(b []byte) uint32 {
	inputLen := len(b)
	o := &s.result
	clear(o[:])
	o[sSchema] = 1
	o[sBytes] = uint32(inputLen)
	s.pn = 0
	s.pos = 0
	s.val = 0

	p := 0
	for p < inputLen {
		if p+3 > inputLen {
			fail(o, 40)
			break
		}
		proto := b[p]
		length := int(b[p+1]) | (int(b[p+2]) << 8)
		p += 3
		if p+length > inputLen {
			fail(o, 41)
			break
		}
		o[sRecords]++
		if proto == 1 {
			s.parseH2(b, p, p+length, o)
		} else if proto == 2 {
			s.parseQuic(b, p, p+length, o)
		} else {
			fail(o, 42)
		}
		p += length
	}
	if s.pn != 0 {
		fail(o, 43)
	}
	return o[sErrors]
}

func main() {
	parser.u8Ctor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	// http2_quic_state stages, runs and reads back in one call, for callers
	// that pass their arrays along. Nothing times it.
	runFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageHttp2QuicState(args[0], args[1].Int(), args[2])
		errs := http2QuicStateStaged()
		readHttp2QuicStateOut(args[2])
		return errs
	})
	stageFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageHttp2QuicState(args[0], args[1].Int(), args[2])
		return nil
	})
	readOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readHttp2QuicStateOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("http2_quic_state", runFn)
	obj.Set("stage_http2_quic_state", stageFn)
	obj.Set("read_http2_quic_state_out", readOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
	runFn.Release()
	stageFn.Release()
	readOutFn.Release()
	disposeFn.Release()
}
