// network-pcap-decode Go / Wasm (GOOS=js GOARCH=wasm) Track A kernel —
// exact mirror of pcap_decode.c and pcap_decode.dart.
//
// Parses a PCAP capture (Ethernet -> IPv4 -> TCP/UDP -> TCP stream reassembly
// + HTTP prefix check / DNS pointer validation), aggregates into a 16-slot
// open-addressed flow table, sorts active flows canonically, and emits the
// little-endian binary summary (16 header u32 words + count * 9 flow u32
// words) into a caller-owned Uint8Array.

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	maxInput    = 262144
	maxOutput   = 4096
	maxFlows    = 16
	headerWords = 16
	flowWords   = 9
	resultMagic = uint32(0x50434150)
)

type pcapFlow struct {
	used          uint32
	protocol      uint32
	src           uint32
	dst           uint32
	srcPort       uint32
	dstPort       uint32
	packets       uint32
	payloadBytes  uint32
	appKind       uint32
	appMessages   uint32
	nextSequence  uint32
	reassemblyLen uint32
	reassembly    [256]byte
}

type pcapDecodeState struct {
	inputBuf    [maxInput]byte
	out32       [maxOutput / 4]uint32
	flows       [maxFlows]pcapFlow
	ordered     [maxFlows]*pcapFlow
	dnsPointers uint32
}

func be16(b []byte, p int) uint32 {
	return (uint32(b[p]) << 8) | uint32(b[p+1])
}

func be32(b []byte, p int) uint32 {
	return (uint32(b[p]) << 24) |
		(uint32(b[p+1]) << 16) |
		(uint32(b[p+2]) << 8) |
		uint32(b[p+3])
}

func le32(b []byte, p int) uint32 {
	return uint32(b[p]) |
		(uint32(b[p+1]) << 8) |
		(uint32(b[p+2]) << 16) |
		(uint32(b[p+3]) << 24)
}

func keyHash(protocol, src, dst, sp, dp uint32) uint32 {
	h := uint32(2166136261)
	h = (h ^ protocol) * 16777619
	h = (h ^ src) * 16777619
	h = (h ^ dst) * 16777619
	h = (h ^ sp) * 16777619
	h = (h ^ dp) * 16777619
	return h
}

func sameFlow(f *pcapFlow, protocol, src, dst, sp, dp uint32) bool {
	return f.protocol == protocol &&
		f.src == src &&
		f.dst == dst &&
		f.srcPort == sp &&
		f.dstPort == dp
}

func startsWith(bytes []byte, length uint32, text string) bool {
	if length < uint32(len(text)) {
		return false
	}
	for i := 0; i < len(text); i++ {
		if bytes[i] != text[i] {
			return false
		}
	}
	return true
}

func (s *pcapDecodeState) dnsValid(bytes []byte, base, length int) bool {
	if length < 12 {
		return false
	}
	qd := be16(bytes, base+4)
	an := be16(bytes, base+6)
	if qd != 1 || an > 1 {
		return false
	}
	o := 12
	labels := 0
	for {
		if o >= length {
			return false
		}
		n := int(bytes[base+o])
		o++
		if n == 0 {
			break
		}
		if (n&0xc0) != 0 || n > 63 || o+n > length {
			return false
		}
		o += n
		labels++
		if labels > 16 {
			return false
		}
	}
	if o+4 > length || be16(bytes, base+o) != 1 || be16(bytes, base+o+2) != 1 {
		return false
	}
	o += 4
	if an == 1 {
		if o+12 > length || (bytes[base+o]&0xc0) != 0xc0 {
			return false
		}
		pointerTarget := (uint32(bytes[base+o]&0x3f) << 8) | uint32(bytes[base+o+1])
		if pointerTarget != 12 {
			return false
		}
		o += 2
		rdlen := int(be16(bytes, base+o+8))
		if be16(bytes, base+o) != 1 ||
			be16(bytes, base+o+2) != 1 ||
			rdlen != 4 ||
			o+10+rdlen != length {
			return false
		}
		s.dnsPointers++
		return true
	}
	return o == length
}

func flowLess(a, b *pcapFlow) bool {
	if a.protocol != b.protocol {
		return a.protocol < b.protocol
	}
	if a.src != b.src {
		return a.src < b.src
	}
	if a.dst != b.dst {
		return a.dst < b.dst
	}
	if a.srcPort != b.srcPort {
		return a.srcPort < b.srcPort
	}
	return a.dstPort < b.dstPort
}

func (s *pcapDecodeState) pcapDecode(inputJs js.Value, length int, outJs js.Value) int {
	clear(s.flows[:])
	var (
		packetRecords     uint32
		ethernetHeaders   uint32
		ipv4Headers       uint32
		tcpHeaders        uint32
		udpHeaders        uint32
		dnsMessages       uint32
		httpMessages      uint32
		reassemblyAppends uint32
		malformed         uint32
		probes            uint32
		packetBytes       uint32
	)
	s.dnsPointers = 0

	if length < 0 || length > maxInput {
		return -5
	}
	if length > 0 {
		js.CopyBytesToGo(s.inputBuf[:length], inputJs)
	}
	bytes := s.inputBuf[:length]

	if length < 24 ||
		le32(bytes, 0) != 0xa1b2c3d4 ||
		bytes[4] != 2 ||
		bytes[5] != 0 ||
		bytes[6] != 4 ||
		bytes[7] != 0 ||
		le32(bytes, 20) != 1 {
		return -1
	}

	offset := 24
	previousSeconds := uint32(0)
	previousMicros := uint32(0)

	for offset < length {
		if offset+16 > length {
			return -2
		}
		seconds := le32(bytes, offset)
		micros := le32(bytes, offset+4)
		if micros >= 1000000 ||
			seconds < previousSeconds ||
			(seconds == previousSeconds && micros < previousMicros) {
			return -7
		}
		previousSeconds = seconds
		previousMicros = micros
		incl := le32(bytes, offset+8)
		orig := le32(bytes, offset+12)
		offset += 16
		if incl != orig || incl > uint32(length-offset) {
			return -3
		}
		packet := offset
		inclInt := int(incl)
		offset += inclInt
		packetRecords++
		packetBytes += incl
		if incl < 14 {
			malformed++
			continue
		}
		ethernetHeaders++
		if be16(bytes, packet+12) != 0x0800 || incl < 34 {
			malformed++
			continue
		}
		const ip = 14
		ihl := int(bytes[packet+ip]&15) * 4
		ipv4Headers++
		total := int(be16(bytes, packet+ip+2))
		if (bytes[packet+ip]>>4) != 4 || ihl != 20 || total < ihl || ip+total > inclInt {
			malformed++
			continue
		}
		if (be16(bytes, packet+ip+6) & 0x3fff) != 0 {
			malformed++
			continue
		}
		protocol := uint32(bytes[packet+ip+9])
		src := be32(bytes, packet+ip+12)
		dst := be32(bytes, packet+ip+16)
		transport := ip + ihl
		var sp, dp uint32
		var payloadOffset int
		sequence := uint32(0)

		if protocol == 6 {
			if transport+20 > ip+total {
				malformed++
				continue
			}
			tcpLen := int(bytes[packet+transport+12]>>4) * 4
			if tcpLen != 20 || transport+tcpLen > ip+total {
				malformed++
				continue
			}
			tcpHeaders++
			sp = be16(bytes, packet+transport)
			dp = be16(bytes, packet+transport+2)
			sequence = be32(bytes, packet+transport+4)
			payloadOffset = transport + tcpLen
		} else if protocol == 17 {
			if transport+8 > ip+total {
				malformed++
				continue
			}
			udpLen := int(be16(bytes, packet+transport+4))
			if udpLen < 8 || transport+udpLen != ip+total {
				malformed++
				continue
			}
			udpHeaders++
			sp = be16(bytes, packet+transport)
			dp = be16(bytes, packet+transport+2)
			payloadOffset = transport + 8
		} else {
			malformed++
			continue
		}

		payloadLenInt := ip + total - payloadOffset
		payloadLen := uint32(payloadLenInt)
		payloadBase := packet + payloadOffset
		slot := keyHash(protocol, src, dst, sp, dp) & (maxFlows - 1)
		var f *pcapFlow
		for attempt := 0; attempt < maxFlows; attempt++ {
			probes++
			cand := &s.flows[slot]
			if cand.used == 0 {
				cand.used = 1
				cand.protocol = protocol
				cand.src = src
				cand.dst = dst
				cand.srcPort = sp
				cand.dstPort = dp
				cand.nextSequence = sequence
				f = cand
				break
			}
			if sameFlow(cand, protocol, src, dst, sp, dp) {
				f = cand
				break
			}
			slot = (slot + 1) & (maxFlows - 1)
		}
		if f == nil {
			return -8
		}

		f.packets++
		f.payloadBytes += payloadLen
		if protocol == 6 {
			if f.packets > 1 && sequence != f.nextSequence {
				malformed++
				f.packets--
				f.payloadBytes -= payloadLen
				continue
			}
			f.nextSequence = sequence + payloadLen
			if f.reassemblyLen+payloadLen > 256 {
				return -4
			}
			copy(f.reassembly[f.reassemblyLen:f.reassemblyLen+payloadLen], bytes[payloadBase:payloadBase+payloadLenInt])
			f.reassemblyLen += payloadLen
			reassemblyAppends++
		} else if (sp == 53 || dp == 53) && s.dnsValid(bytes, payloadBase, payloadLenInt) {
			f.appKind = 2
			f.appMessages++
			dnsMessages++
		} else {
			malformed++
		}
	}

	count := 0
	for i := 0; i < maxFlows; i++ {
		f := &s.flows[i]
		if f.used == 0 {
			continue
		}
		if f.protocol == 6 {
			if startsWith(f.reassembly[:], f.reassemblyLen, "GET ") ||
				startsWith(f.reassembly[:], f.reassemblyLen, "HTTP/") {
				f.appKind = 1
				f.appMessages = 1
				httpMessages++
			} else {
				malformed++
			}
		}
		s.ordered[count] = f
		count++
	}

	for i := 1; i < count; i++ {
		value := s.ordered[i]
		j := i
		for j > 0 && flowLess(value, s.ordered[j-1]) {
			s.ordered[j] = s.ordered[j-1]
			j--
		}
		s.ordered[j] = value
	}

	resultLen := (headerWords + count*flowWords) * 4
	if resultLen > maxOutput {
		return -6
	}

	out32 := s.out32[:]
	out32[0] = resultMagic
	out32[1] = 1
	out32[2] = packetRecords
	out32[3] = ethernetHeaders
	out32[4] = ipv4Headers
	out32[5] = tcpHeaders
	out32[6] = udpHeaders
	out32[7] = dnsMessages
	out32[8] = httpMessages
	out32[9] = s.dnsPointers
	out32[10] = reassemblyAppends
	out32[11] = malformed
	out32[12] = uint32(count)
	out32[13] = probes
	out32[14] = packetBytes
	out32[15] = uint32(headerWords + count*flowWords)

	for i := 0; i < count; i++ {
		f := s.ordered[i]
		r := headerWords + i*flowWords
		out32[r] = f.protocol
		out32[r+1] = f.src
		out32[r+2] = f.dst
		out32[r+3] = f.srcPort
		out32[r+4] = f.dstPort
		out32[r+5] = f.packets
		out32[r+6] = f.payloadBytes
		out32[r+7] = f.appKind
		out32[r+8] = f.appMessages
	}

	if resultLen > 0 {
		outBytes := unsafe.Slice((*byte)(unsafe.Pointer(&s.out32[0])), resultLen)
		js.CopyBytesToJS(outJs, outBytes)
	}
	return resultLen
}

func main() {
	state := &pcapDecodeState{}
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("pcap_decode", js.FuncOf(func(this js.Value, args []js.Value) any {
		return state.pcapDecode(args[0], args[1].Int(), args[2])
	}))
	obj.Set("__dispose", js.FuncOf(func(this js.Value, args []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
