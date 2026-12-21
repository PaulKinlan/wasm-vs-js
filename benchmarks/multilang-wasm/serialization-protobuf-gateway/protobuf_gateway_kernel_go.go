// serialization-protobuf-gateway Go/Wasm kernel (Track A) — exact mirror of
// protobuf_gateway_kernel.dart and protobuf_gateway_kernel.c.
//
// Walks every varint tag + payload + length prefix in the frozen 1,534,122-byte
// fixture (10,000 framed protobuf messages), decodes fields 1..11, applies the
// (active && status != 3 && id % 3 == 0) filter, and mixes the 48-byte
// per-message summary into an FNV-1a stream (oracle 0x184d983e).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const messageCount = 10000

var uint8ArrayCtor js.Value

type gatewayState struct {
	fixture []byte
	fnv     uint32
	cur     int

	vLo    uint32
	vHi    uint32
	vUsed  uint32
	skipVb uint32

	mIdLo       uint32
	mIdHi       uint32
	mActive     uint32
	mStatus     uint32
	mNameLen    uint32
	mTagCount   uint32
	mMapCount   uint32
	mPayloadLen uint32
	mChoiceKind uint32
	mNoteLen    uint32
	mCode       uint32

	dFields        uint32
	dVarintBytes   uint32
	dUnknownFields uint32
	fixtureLen     int
	results        [8]uint32
}

var gw gatewayState

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func (s *gatewayState) readU32LE(off int) uint32 {
	b := s.fixture
	return uint32(b[off]) |
		(uint32(b[off+1]) << 8) |
		(uint32(b[off+2]) << 16) |
		(uint32(b[off+3]) << 24)
}

func (s *gatewayState) fnvMixU32(v uint32) {
	h := s.fnv
	h = (h ^ (v & 0xff)) * 0x01000193
	h = (h ^ ((v >> 8) & 0xff)) * 0x01000193
	h = (h ^ ((v >> 16) & 0xff)) * 0x01000193
	h = (h ^ ((v >> 24) & 0xff)) * 0x01000193
	s.fnv = h
}

func (s *gatewayState) readVarint(end int) int {
	var value uint64
	var shift uint
	var used uint32
	b := s.fixture
	for i := 0; i < 10; i++ {
		if s.cur >= end {
			return -1
		}
		octet := b[s.cur]
		s.cur++
		used++
		value |= uint64(octet&0x7f) << shift
		if (octet & 0x80) == 0 {
			s.vLo = uint32(value)
			s.vHi = uint32(value >> 32)
			s.vUsed = used
			return 0
		}
		shift += 7
	}
	return -2
}

func (s *gatewayState) skipField(end int, wire uint32) int {
	s.skipVb = 0
	switch wire {
	case 0:
		if s.readVarint(end) != 0 {
			return -1
		}
		s.skipVb = s.vUsed
		return 0
	case 1:
		if s.cur > end || end-s.cur < 8 {
			return -1
		}
		s.cur += 8
		return 0
	case 2:
		if s.readVarint(end) != 0 {
			return -1
		}
		if s.vHi != 0 || int(s.vLo) > end-s.cur {
			return -1
		}
		s.cur += int(s.vLo)
		s.skipVb = s.vUsed
		return 0
	case 5:
		if s.cur > end || end-s.cur < 4 {
			return -1
		}
		s.cur += 4
		return 0
	default:
		return -1
	}
}

func (s *gatewayState) parseMapEntry(start, end int) int {
	s.cur = start
	for s.cur < end {
		if s.readVarint(end) != 0 {
			return -1
		}
		wire := s.vLo & 7
		if s.skipField(end, wire) != 0 {
			return -1
		}
	}
	s.mMapCount++
	return 0
}

func (s *gatewayState) resetMessage() {
	s.mIdLo = 0
	s.mIdHi = 0
	s.mActive = 0
	s.mStatus = 0
	s.mNameLen = 0
	s.mTagCount = 0
	s.mMapCount = 0
	s.mPayloadLen = 0
	s.mChoiceKind = 0
	s.mNoteLen = 0
	s.mCode = 0
}

func (s *gatewayState) decodeMessage(start, end int) int {
	s.resetMessage()
	s.cur = start
	var fields uint32
	var varintBytes uint32
	var unknownFields uint32
	for s.cur < end {
		if s.readVarint(end) != 0 {
			return -1
		}
		if s.vHi != 0 {
			return -2
		}
		field := s.vLo >> 3
		wire := s.vLo & 7
		if field == 0 {
			return -3
		}
		fields++
		varintBytes += s.vUsed
		if field == 1 && wire == 0 {
			if s.readVarint(end) != 0 {
				return -4
			}
			s.mIdLo = s.vLo
			s.mIdHi = s.vHi
			varintBytes += s.vUsed
		} else if field == 2 && wire == 2 {
			if s.readVarint(end) != 0 {
				return -5
			}
			if s.vHi != 0 || int(s.vLo) > end-s.cur {
				return -6
			}
			s.mNameLen = s.vLo
			s.cur += int(s.vLo)
			varintBytes += s.vUsed
		} else if field == 3 && wire == 0 {
			if s.readVarint(end) != 0 {
				return -7
			}
			if s.vLo != 0 || s.vHi != 0 {
				s.mActive = 1
			} else {
				s.mActive = 0
			}
			varintBytes += s.vUsed
		} else if field == 4 && wire == 1 {
			if end-s.cur < 8 {
				return -8
			}
			s.cur += 8
		} else if field == 5 && wire == 0 {
			if s.readVarint(end) != 0 {
				return -9
			}
			s.mStatus = s.vLo
			varintBytes += s.vUsed
		} else if field == 6 && wire == 2 {
			if s.readVarint(end) != 0 {
				return -10
			}
			if s.vHi != 0 || int(s.vLo) > end-s.cur {
				return -11
			}
			s.cur += int(s.vLo)
			s.mTagCount++
			varintBytes += s.vUsed
		} else if field == 7 && wire == 2 {
			if s.readVarint(end) != 0 {
				return -12
			}
			if s.vHi != 0 || int(s.vLo) > end-s.cur {
				return -13
			}
			u2 := s.vUsed
			nextCur := s.cur + int(s.vLo)
			if s.parseMapEntry(s.cur, nextCur) != 0 {
				return -14
			}
			s.cur = nextCur
			varintBytes += u2
		} else if field == 8 && wire == 2 {
			if s.readVarint(end) != 0 {
				return -15
			}
			if s.vHi != 0 || int(s.vLo) > end-s.cur {
				return -16
			}
			s.mPayloadLen = s.vLo
			s.cur += int(s.vLo)
			varintBytes += s.vUsed
		} else if field == 9 && wire == 2 {
			if s.readVarint(end) != 0 {
				return -17
			}
			if s.vHi != 0 || int(s.vLo) > end-s.cur {
				return -18
			}
			s.mNoteLen = s.vLo
			s.mChoiceKind = 9
			s.cur += int(s.vLo)
			varintBytes += s.vUsed
		} else if field == 10 && wire == 0 {
			if s.readVarint(end) != 0 {
				return -19
			}
			s.mCode = s.vLo
			s.mChoiceKind = 10
			varintBytes += s.vUsed
		} else if field == 11 && wire == 5 {
			if end-s.cur < 4 {
				return -20
			}
			s.cur += 4
		} else {
			if s.skipField(end, wire) != 0 {
				return -21
			}
			unknownFields++
			varintBytes += s.skipVb
		}
	}
	if s.cur != end {
		return -22
	}
	s.dFields = fields
	s.dVarintBytes = varintBytes
	s.dUnknownFields = unknownFields
	return 0
}

func mod3U64(lo, hi uint32) uint32 {
	v := (uint64(hi) << 32) | uint64(lo)
	return uint32(v % 3)
}

func stageProtobufGateway(_ js.Value, args []js.Value) any {
	fixtureJs := args[0]
	fixtureLen := args[2].Int()
	gw.fixtureLen = fixtureLen
	if fixtureLen >= 4 {
		if cap(gw.fixture) < fixtureLen {
			gw.fixture = make([]byte, fixtureLen)
		}
		gw.fixture = gw.fixture[:fixtureLen]
		js.CopyBytesToGo(gw.fixture, fixtureJs)
	}
	return nil
}

func runProtobufGateway() int32 {
	fixtureLen := gw.fixtureLen
	if fixtureLen < 4 {
		return -1
	}

	gw.fnv = 0x811c9dc5
	count := gw.readU32LE(0)
	if count != messageCount {
		return -2
	}

	msgCur := 4
	var cMessages uint32
	var cFields uint32
	var cVarintBytes uint32
	var cUnknownFields uint32
	var cFiltered uint32

	for i := 0; i < messageCount; i++ {
		if msgCur+4 > fixtureLen {
			return -3
		}
		n := int(gw.readU32LE(msgCur))
		msgCur += 4
		if msgCur+n > fixtureLen {
			return -4
		}
		if gw.decodeMessage(msgCur, msgCur+n) != 0 {
			return -5
		}
		msgCur += n
		cMessages++
		cFields += gw.dFields
		cVarintBytes += gw.dVarintBytes
		cUnknownFields += gw.dUnknownFields
		var pass uint32
		if gw.mActive != 0 && gw.mStatus != 3 && mod3U64(gw.mIdLo, gw.mIdHi) == 0 {
			pass = 1
			cFiltered++
		}
		gw.fnvMixU32(gw.mIdLo)
		gw.fnvMixU32(gw.mIdHi)
		gw.fnvMixU32(gw.mActive)
		gw.fnvMixU32(gw.mStatus)
		gw.fnvMixU32(gw.mNameLen)
		gw.fnvMixU32(gw.mTagCount)
		gw.fnvMixU32(gw.mMapCount)
		gw.fnvMixU32(gw.mPayloadLen)
		gw.fnvMixU32(gw.mChoiceKind)
		gw.fnvMixU32(gw.mNoteLen)
		gw.fnvMixU32(gw.mCode)
		gw.fnvMixU32(pass)
	}
	if msgCur != fixtureLen {
		return -6
	}

	gw.results[0] = cMessages
	gw.results[1] = cFields
	gw.results[2] = cVarintBytes
	gw.results[3] = cUnknownFields
	gw.results[4] = cFiltered
	gw.results[5] = uint32(fixtureLen)
	gw.results[6] = gw.fnv
	gw.results[7] = 0
	return 0
}

//go:wasmexport protobuf_gateway_staged
func protobufGatewayStaged() int32 {
	return runProtobufGateway()
}

//go:wasmexport protobuf_gateway_out
func protobufGatewayOut(i uint32) uint32 {
	return gw.results[i]
}

func protobufGateway(this js.Value, args []js.Value) any {
	stageProtobufGateway(this, args)
	status := runProtobufGateway()
	if status != 0 {
		return int(status)
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&gw.results[0])), len(gw.results)*4)
	js.CopyBytesToJS(asUint8Array(args[1]), raw)
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	stageFn := js.FuncOf(stageProtobufGateway)
	legacyFn := js.FuncOf(protobufGateway)
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_protobuf_gateway", stageFn)
	obj.Set("protobuf_gateway", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
}
