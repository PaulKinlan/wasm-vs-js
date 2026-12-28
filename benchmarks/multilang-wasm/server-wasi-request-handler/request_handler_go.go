// server-wasi-request-handler Go/Wasm kernel (Track A) — exact mirror of
// request_handler.dart and request_handler.c.
//
// Byte-level JSON parsing, pure RFC 2104 HMAC-SHA-256 verification with fixed
// 32-byte key, 256-SKU inventory update (200/401/409), and canonical JSON
// response rendering folded into FNV-1a (oracle 0x919b1f4d).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	maxInputBytes = 262144
	skuCount      = 256
)

var (
	hmacKey = [32]byte{
		0x77, 0x61, 0x73, 0x6d, 0x2d, 0x76, 0x73, 0x2d,
		0x6a, 0x73, 0x2d, 0x62, 0x65, 0x6e, 0x63, 0x68,
		0x6d, 0x61, 0x72, 0x6b, 0x2d, 0x74, 0x65, 0x73,
		0x74, 0x2d, 0x6b, 0x65, 0x79, 0x2d, 0x33, 0x32,
	}

	sha256K = [64]uint32{
		0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
		0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
		0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
		0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
		0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
		0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
		0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
		0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
	}

	litId       = []byte(`{"id":`)
	lit401      = []byte(`,"status":401,"error":"unauthorized"}` + "\n")
	lit200Sku   = []byte(`,"status":200,"sku":`)
	litQty      = []byte(`,"qty":`)
	litTotal    = []byte(`,"total":`)
	litStock    = []byte(`,"stock":`)
	lit409Sku   = []byte(`,"status":409,"sku":`)
	litOosStock = []byte(`,"error":"out_of_stock","stock":`)

	uint8ArrayCtor js.Value
)

type handlerState struct {
	inputBuf [maxInputBytes]byte
	invPrice [skuCount]uint32
	invStock [skuCount]uint32
	shaState [8]uint32
	shaW     [64]uint32
	shaBlock [64]byte
	pad      [64]byte
	inner    [32]byte
	sigBytes [32]byte
	macOut   [32]byte
	msgBuf   [64]byte
	respBuf  [128]byte
	inputLen int
	results  [6]uint32
}

var rh handlerState

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func rotr32(x uint32, n uint) uint32 {
	return (x >> n) | (x << (32 - n))
}

func (s *handlerState) sha256Compress(block *[64]byte) {
	w := &s.shaW
	for i := 0; i < 16; i++ {
		j := i << 2
		w[i] = (uint32(block[j]) << 24) |
			(uint32(block[j+1]) << 16) |
			(uint32(block[j+2]) << 8) |
			uint32(block[j+3])
	}
	for i := 16; i < 64; i++ {
		w15 := w[i-15]
		w2 := w[i-2]
		s0 := rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >> 3)
		s1 := rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >> 10)
		w[i] = w[i-16] + s0 + w[i-7] + s1
	}

	a := s.shaState[0]
	b := s.shaState[1]
	c := s.shaState[2]
	d := s.shaState[3]
	e := s.shaState[4]
	f := s.shaState[5]
	g := s.shaState[6]
	h := s.shaState[7]

	for i := 0; i < 64; i++ {
		s1 := rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)
		ch := (e & f) ^ ((^e) & g)
		temp1 := h + s1 + ch + sha256K[i] + w[i]
		s0 := rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)
		maj := (a & b) ^ (a & c) ^ (b & c)
		temp2 := s0 + maj

		h = g
		g = f
		f = e
		e = d + temp1
		d = c
		c = b
		b = a
		a = temp1 + temp2
	}

	s.shaState[0] += a
	s.shaState[1] += b
	s.shaState[2] += c
	s.shaState[3] += d
	s.shaState[4] += e
	s.shaState[5] += f
	s.shaState[6] += g
	s.shaState[7] += h
}

func (s *handlerState) sha256Reset() {
	s.shaState[0] = 0x6a09e667
	s.shaState[1] = 0xbb67ae85
	s.shaState[2] = 0x3c6ef372
	s.shaState[3] = 0xa54ff53a
	s.shaState[4] = 0x510e527f
	s.shaState[5] = 0x9b05688c
	s.shaState[6] = 0x1f83d9ab
	s.shaState[7] = 0x5be0cd19
}

func (s *handlerState) sha256FinishShort(data []byte, length int, totalBits uint32, out *[32]byte) {
	block := &s.shaBlock
	for i := 0; i < 64; i++ {
		block[i] = 0
	}
	for i := 0; i < length; i++ {
		block[i] = data[i]
	}
	block[length] = 0x80
	block[60] = byte(totalBits >> 24)
	block[61] = byte(totalBits >> 16)
	block[62] = byte(totalBits >> 8)
	block[63] = byte(totalBits)
	s.sha256Compress(block)
	for i := 0; i < 8; i++ {
		v := s.shaState[i]
		out[i*4] = byte(v >> 24)
		out[i*4+1] = byte(v >> 16)
		out[i*4+2] = byte(v >> 8)
		out[i*4+3] = byte(v)
	}
}

func (s *handlerState) hmacSha256(msg []byte, msgLen int, out *[32]byte) {
	s.sha256Reset()
	for i := 0; i < 32; i++ {
		s.pad[i] = hmacKey[i] ^ 0x36
	}
	for i := 32; i < 64; i++ {
		s.pad[i] = 0x36
	}
	s.sha256Compress(&s.pad)
	s.sha256FinishShort(msg, msgLen, uint32(64+msgLen)*8, &s.inner)

	s.sha256Reset()
	for i := 0; i < 32; i++ {
		s.pad[i] = hmacKey[i] ^ 0x5c
	}
	for i := 32; i < 64; i++ {
		s.pad[i] = 0x5c
	}
	s.sha256Compress(&s.pad)
	s.sha256FinishShort(s.inner[:], 32, (64+32)*8, out)
}

func writeLit(buf []byte, pos int, lit []byte) int {
	copy(buf[pos:], lit)
	return pos + len(lit)
}

func writeUint(buf []byte, pos int, val uint32) int {
	v := val
	if v == 0 {
		buf[pos] = 0x30
		return pos + 1
	}
	start := pos
	for v > 0 {
		q := v / 10
		buf[pos] = byte(0x30 + (v - q*10))
		pos++
		v = q
	}
	lo := start
	hi := pos - 1
	for lo < hi {
		buf[lo], buf[hi] = buf[hi], buf[lo]
		lo++
		hi--
	}
	return pos
}

func hexVal(b byte) int {
	if b >= 0x30 && b <= 0x39 {
		return int(b - 0x30)
	}
	if b >= 0x61 && b <= 0x66 {
		return int(b - 0x61 + 10)
	}
	if b >= 0x41 && b <= 0x46 {
		return int(b - 0x41 + 10)
	}
	return -1
}

func stageRequestHandler(_ js.Value, args []js.Value) any {
	inputJs := args[0]
	length := args[2].Int()
	if length < 0 {
		length = 0
	}
	if length > maxInputBytes {
		length = maxInputBytes
	}
	rh.inputLen = length
	if length > 0 {
		js.CopyBytesToGo(rh.inputBuf[:length], inputJs)
	}
	return nil
}

func runRequestHandler() uint32 {
	length := rh.inputLen
	inputBuf := rh.inputBuf[:length]

	for sku := uint32(0); sku < skuCount; sku++ {
		rh.invPrice[sku] = 199 + ((sku*37+13)%50)*100
		rh.invStock[sku] = 8 + ((sku*17 + 5) % 24)
	}

	var totalReqs uint32
	var okCount uint32
	var authFailCount uint32
	var oosCount uint32
	var revenueCentsLo uint32
	responseHash := uint32(0x811c9dc5)

	pos := 0
	for pos < length {
		lineStart := pos
		for pos < length && inputBuf[pos] != 0x0a {
			pos++
		}
		lineEnd := pos
		if pos < length && inputBuf[pos] == 0x0a {
			pos++
		}

		p := lineStart
		for p < lineEnd && (inputBuf[p] == 0x20 || inputBuf[p] == 0x09 || inputBuf[p] == 0x0d) {
			p++
		}
		if p >= lineEnd {
			continue
		}

		totalReqs++

		var reqId uint32
		var sku uint32
		var qty uint32
		seenMask := 0
		sigValid := 0
		parseOk := 1

		if inputBuf[p] != 0x7b {
			parseOk = 0
		} else {
			p++
			for p < lineEnd {
				for p < lineEnd && (inputBuf[p] == 0x20 || inputBuf[p] == 0x09 || inputBuf[p] == 0x0d) {
					p++
				}
				if p < lineEnd && inputBuf[p] == 0x7d {
					p++
					break
				}
				if p >= lineEnd || inputBuf[p] != 0x22 {
					parseOk = 0
					break
				}
				p++
				kStart := p
				for p < lineEnd && inputBuf[p] != 0x22 {
					p++
				}
				if p >= lineEnd {
					parseOk = 0
					break
				}
				kLen := p - kStart
				p++

				for p < lineEnd && (inputBuf[p] == 0x20 || inputBuf[p] == 0x09 || inputBuf[p] == 0x0d) {
					p++
				}
				if p >= lineEnd || inputBuf[p] != 0x3a {
					parseOk = 0
					break
				}
				p++
				for p < lineEnd && (inputBuf[p] == 0x20 || inputBuf[p] == 0x09 || inputBuf[p] == 0x0d) {
					p++
				}

				keyKind := 0
				if kLen == 2 && inputBuf[kStart] == 0x69 && inputBuf[kStart+1] == 0x64 {
					keyKind = 1
				} else if kLen == 3 && inputBuf[kStart] == 0x73 && inputBuf[kStart+1] == 0x6b && inputBuf[kStart+2] == 0x75 {
					keyKind = 2
				} else if kLen == 3 && inputBuf[kStart] == 0x71 && inputBuf[kStart+1] == 0x74 && inputBuf[kStart+2] == 0x79 {
					keyKind = 3
				} else if kLen == 3 && inputBuf[kStart] == 0x73 && inputBuf[kStart+1] == 0x69 && inputBuf[kStart+2] == 0x67 {
					keyKind = 4
				}

				if keyKind >= 1 && keyKind <= 3 {
					if p >= lineEnd || inputBuf[p] < 0x30 || inputBuf[p] > 0x39 {
						parseOk = 0
						break
					}
					var val uint32
					for p < lineEnd && inputBuf[p] >= 0x30 && inputBuf[p] <= 0x39 {
						val = val*10 + uint32(inputBuf[p]-0x30)
						p++
					}
					if keyKind == 1 {
						reqId = val
						seenMask |= 1
					} else if keyKind == 2 {
						sku = val
						seenMask |= 2
					} else {
						qty = val
						seenMask |= 4
					}
				} else if keyKind == 4 {
					if p >= lineEnd || inputBuf[p] != 0x22 {
						parseOk = 0
						break
					}
					p++
					sStart := p
					for p < lineEnd && inputBuf[p] != 0x22 {
						p++
					}
					if p >= lineEnd {
						parseOk = 0
						break
					}
					sLen := p - sStart
					p++
					if sLen == 64 {
						okHex := 1
						for i := 0; i < 32; i++ {
							hi := hexVal(inputBuf[sStart+(i<<1)])
							lo := hexVal(inputBuf[sStart+(i<<1)+1])
							if hi < 0 || lo < 0 {
								okHex = 0
								break
							}
							rh.sigBytes[i] = byte((hi << 4) | lo)
						}
						sigValid = okHex
					} else {
						sigValid = 0
					}
					seenMask |= 8
				} else {
					if p < lineEnd && inputBuf[p] == 0x22 {
						p++
						for p < lineEnd && inputBuf[p] != 0x22 {
							p++
						}
						if p < lineEnd {
							p++
						}
					} else {
						for p < lineEnd && inputBuf[p] != 0x2c && inputBuf[p] != 0x7d {
							p++
						}
					}
				}

				for p < lineEnd && (inputBuf[p] == 0x20 || inputBuf[p] == 0x09 || inputBuf[p] == 0x0d) {
					p++
				}
				if p < lineEnd && inputBuf[p] == 0x2c {
					p++
				} else if p < lineEnd && inputBuf[p] == 0x7d {
					p++
					break
				} else {
					parseOk = 0
					break
				}
			}
		}

		authOk := 0
		if parseOk != 0 && seenMask == 15 && sigValid != 0 {
			mlen := 0
			mlen = writeUint(rh.msgBuf[:], mlen, reqId)
			rh.msgBuf[mlen] = 0x3a
			mlen++
			mlen = writeUint(rh.msgBuf[:], mlen, sku)
			rh.msgBuf[mlen] = 0x3a
			mlen++
			mlen = writeUint(rh.msgBuf[:], mlen, qty)

			rh.hmacSha256(rh.msgBuf[:], mlen, &rh.macOut)
			var diff byte
			for i := 0; i < 32; i++ {
				diff |= rh.macOut[i] ^ rh.sigBytes[i]
			}
			if diff == 0 {
				authOk = 1
			}
		}

		rlen := 0
		if authOk == 0 {
			authFailCount++
			rlen = writeLit(rh.respBuf[:], rlen, litId)
			rlen = writeUint(rh.respBuf[:], rlen, reqId)
			rlen = writeLit(rh.respBuf[:], rlen, lit401)
		} else if sku < skuCount && qty > 0 && rh.invStock[sku] >= qty {
			rh.invStock[sku] -= qty
			remaining := rh.invStock[sku]
			total := rh.invPrice[sku] * qty
			revenueCentsLo += total
			okCount++
			rlen = writeLit(rh.respBuf[:], rlen, litId)
			rlen = writeUint(rh.respBuf[:], rlen, reqId)
			rlen = writeLit(rh.respBuf[:], rlen, lit200Sku)
			rlen = writeUint(rh.respBuf[:], rlen, sku)
			rlen = writeLit(rh.respBuf[:], rlen, litQty)
			rlen = writeUint(rh.respBuf[:], rlen, qty)
			rlen = writeLit(rh.respBuf[:], rlen, litTotal)
			rlen = writeUint(rh.respBuf[:], rlen, total)
			rlen = writeLit(rh.respBuf[:], rlen, litStock)
			rlen = writeUint(rh.respBuf[:], rlen, remaining)
			rh.respBuf[rlen] = 0x7d
			rlen++
			rh.respBuf[rlen] = 0x0a
			rlen++
		} else {
			oosCount++
			var remaining uint32
			if sku < skuCount {
				remaining = rh.invStock[sku]
			}
			rlen = writeLit(rh.respBuf[:], rlen, litId)
			rlen = writeUint(rh.respBuf[:], rlen, reqId)
			rlen = writeLit(rh.respBuf[:], rlen, lit409Sku)
			rlen = writeUint(rh.respBuf[:], rlen, sku)
			rlen = writeLit(rh.respBuf[:], rlen, litOosStock)
			rlen = writeUint(rh.respBuf[:], rlen, remaining)
			rh.respBuf[rlen] = 0x7d
			rlen++
			rh.respBuf[rlen] = 0x0a
			rlen++
		}

		for i := 0; i < rlen; i++ {
			responseHash = (responseHash ^ uint32(rh.respBuf[i])) * 0x01000193
		}
	}

	rh.results[0] = totalReqs
	rh.results[1] = okCount
	rh.results[2] = authFailCount
	rh.results[3] = oosCount
	rh.results[4] = revenueCentsLo
	rh.results[5] = responseHash
	return responseHash
}

//go:wasmexport request_handler_staged
func requestHandlerStaged() uint32 {
	return runRequestHandler()
}

func requestHandler(this js.Value, args []js.Value) any {
	stageRequestHandler(this, args)
	hash := runRequestHandler()
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&rh.results[0])), len(rh.results)*4)
	js.CopyBytesToJS(asUint8Array(args[1]), raw)
	return hash
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	stageFn := js.FuncOf(stageRequestHandler)
	legacyFn := js.FuncOf(requestHandler)
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_request_handler", stageFn)
	obj.Set("request_handler", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
}
