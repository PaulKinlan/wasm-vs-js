//go:build js && wasm

// crypto-authenticated-stream Go / Wasm (Bundled GC) Track A kernel — mirrors
// benchmarks/multilang-wasm/crypto-authenticated-stream/crypto.c & crypto.dart
// exactly: ChaCha20 stream + 26-bit-limb Poly1305 (RFC 8439 arithmetic),
// seal/open ABI, bit-identical across all frame sizes.

package main

import (
	"sync"
	"syscall/js"
)

var uint8ArrayCtor = js.Global().Get("Uint8Array")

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

func copyBytesFromJS(dst []byte, src js.Value) {
	if len(dst) == 0 {
		return
	}
	u8 := asUint8Array(src)
	if u8.Get("byteLength").Int() == 0 {
		return
	}
	js.CopyBytesToGo(dst, u8)
}

func copyBytesToJS(dst js.Value, src []byte) {
	if len(src) == 0 {
		return
	}
	u8 := asUint8Array(dst)
	if u8.Get("byteLength").Int() == 0 {
		return
	}
	js.CopyBytesToJS(u8, src)
}

func load32(p []byte, o int) uint32 {
	return uint32(p[o]) | uint32(p[o+1])<<8 | uint32(p[o+2])<<16 | uint32(p[o+3])<<24
}

func store32(p []byte, o int, x uint32) {
	p[o] = byte(x)
	p[o+1] = byte(x >> 8)
	p[o+2] = byte(x >> 16)
	p[o+3] = byte(x >> 24)
}

func store64(p []byte, o int, x uint64) {
	for i := 0; i < 8; i++ {
		p[o+i] = byte(x >> (uint(i) * 8))
	}
}

func rotl(x uint32, n uint) uint32 {
	return (x << n) | (x >> (32 - n))
}

func qr(x *[16]uint32, a, b, c, d int) {
	x[a] += x[b]
	x[d] = rotl(x[d]^x[a], 16)
	x[c] += x[d]
	x[b] = rotl(x[b]^x[c], 12)
	x[a] += x[b]
	x[d] = rotl(x[d]^x[a], 8)
	x[c] += x[d]
	x[b] = rotl(x[b]^x[c], 7)
}

func chachaBlock(key []byte, counter uint32, nonce []byte, out []byte) {
	var initial, x [16]uint32
	initial[0] = 0x61707865
	initial[1] = 0x3320646e
	initial[2] = 0x79622d32
	initial[3] = 0x6b206574
	for i := 0; i < 8; i++ {
		initial[4+i] = load32(key, i*4)
	}
	initial[12] = counter
	initial[13] = load32(nonce, 0)
	initial[14] = load32(nonce, 4)
	initial[15] = load32(nonce, 8)
	x = initial
	for i := 0; i < 10; i++ {
		qr(&x, 0, 4, 8, 12)
		qr(&x, 1, 5, 9, 13)
		qr(&x, 2, 6, 10, 14)
		qr(&x, 3, 7, 11, 15)
		qr(&x, 0, 5, 10, 15)
		qr(&x, 1, 6, 11, 12)
		qr(&x, 2, 7, 8, 13)
		qr(&x, 3, 4, 9, 14)
	}
	for i := 0; i < 16; i++ {
		store32(out, i*4, x[i]+initial[i])
	}
}

func streamXor(key, nonce, in []byte, length int, out []byte) {
	var block [64]byte
	var counter uint32 = 1
	for off := 0; off < length; off += 64 {
		chachaBlock(key, counter, nonce, block[:])
		n := length - off
		if n > 64 {
			n = 64
		}
		for i := 0; i < n; i++ {
			out[off+i] = in[off+i] ^ block[i]
		}
		counter++
	}
}

type polyState struct {
	r0, r1, r2, r3, r4 uint32
	s1, s2, s3, s4     uint32
	h0, h1, h2, h3, h4 uint32
	pad0, pad1, pad2, pad3 uint32
}

func polyInit(st *polyState, key []byte) {
	t0 := load32(key, 0)
	t1 := load32(key, 4)
	t2 := load32(key, 8)
	t3 := load32(key, 12)
	st.r0 = t0 & 0x3ffffff
	st.r1 = ((t0 >> 26) | (t1 << 6)) & 0x3ffff03
	st.r2 = ((t1 >> 20) | (t2 << 12)) & 0x3ffc0ff
	st.r3 = ((t2 >> 14) | (t3 << 18)) & 0x3f03fff
	st.r4 = (t3 >> 8) & 0x00fffff
	st.s1 = st.r1 * 5
	st.s2 = st.r2 * 5
	st.s3 = st.r3 * 5
	st.s4 = st.r4 * 5
	st.h0, st.h1, st.h2, st.h3, st.h4 = 0, 0, 0, 0, 0
	st.pad0 = load32(key, 16)
	st.pad1 = load32(key, 20)
	st.pad2 = load32(key, 24)
	st.pad3 = load32(key, 28)
}

func polyBlock(st *polyState, m []byte, hibit uint32) {
	t0 := load32(m, 0)
	t1 := load32(m, 4)
	t2 := load32(m, 8)
	t3 := load32(m, 12)
	h0 := st.h0 + (t0 & 0x3ffffff)
	h1 := st.h1 + (((t0 >> 26) | (t1 << 6)) & 0x3ffffff)
	h2 := st.h2 + (((t1 >> 20) | (t2 << 12)) & 0x3ffffff)
	h3 := st.h3 + (((t2 >> 14) | (t3 << 18)) & 0x3ffffff)
	h4 := st.h4 + (t3 >> 8) + hibit
	d0 := uint64(h0)*uint64(st.r0) + uint64(h1)*uint64(st.s4) + uint64(h2)*uint64(st.s3) + uint64(h3)*uint64(st.s2) + uint64(h4)*uint64(st.s1)
	d1 := uint64(h0)*uint64(st.r1) + uint64(h1)*uint64(st.r0) + uint64(h2)*uint64(st.s4) + uint64(h3)*uint64(st.s3) + uint64(h4)*uint64(st.s2)
	d2 := uint64(h0)*uint64(st.r2) + uint64(h1)*uint64(st.r1) + uint64(h2)*uint64(st.r0) + uint64(h3)*uint64(st.s4) + uint64(h4)*uint64(st.s3)
	d3 := uint64(h0)*uint64(st.r3) + uint64(h1)*uint64(st.r2) + uint64(h2)*uint64(st.r1) + uint64(h3)*uint64(st.r0) + uint64(h4)*uint64(st.s4)
	d4 := uint64(h0)*uint64(st.r4) + uint64(h1)*uint64(st.r3) + uint64(h2)*uint64(st.r2) + uint64(h3)*uint64(st.r1) + uint64(h4)*uint64(st.r0)

	c := uint32(d0 >> 26)
	h0 = uint32(d0) & 0x3ffffff
	d1 += uint64(c)
	c = uint32(d1 >> 26)
	h1 = uint32(d1) & 0x3ffffff
	d2 += uint64(c)
	c = uint32(d2 >> 26)
	h2 = uint32(d2) & 0x3ffffff
	d3 += uint64(c)
	c = uint32(d3 >> 26)
	h3 = uint32(d3) & 0x3ffffff
	d4 += uint64(c)
	c = uint32(d4 >> 26)
	h4 = uint32(d4) & 0x3ffffff
	h0 += c * 5
	c = h0 >> 26
	h0 &= 0x3ffffff
	h1 += c
	st.h0, st.h1, st.h2, st.h3, st.h4 = h0, h1, h2, h3, h4
}

func polyUpdate(st *polyState, m []byte, length int) {
	mp := 0
	rem := length
	for rem >= 16 {
		polyBlock(st, m[mp:mp+16], 1<<24)
		mp += 16
		rem -= 16
	}
	if rem > 0 {
		var b [16]byte
		copy(b[:rem], m[mp:mp+rem])
		b[rem] = 1
		polyBlock(st, b[:], 0)
	}
}

func polyPadded(st *polyState, m []byte, length int) {
	mp := 0
	rem := length
	for rem >= 16 {
		polyBlock(st, m[mp:mp+16], 1<<24)
		mp += 16
		rem -= 16
	}
	if rem > 0 {
		var b [16]byte
		copy(b[:rem], m[mp:mp+rem])
		polyBlock(st, b[:], 1<<24)
	}
}

func polyFinish(st *polyState, tag []byte) {
	h0, h1, h2, h3, h4 := st.h0, st.h1, st.h2, st.h3, st.h4
	c := h1 >> 26
	h1 &= 0x3ffffff
	h2 += c
	c = h2 >> 26
	h2 &= 0x3ffffff
	h3 += c
	c = h3 >> 26
	h3 &= 0x3ffffff
	h4 += c
	c = h4 >> 26
	h4 &= 0x3ffffff
	h0 += c * 5
	c = h0 >> 26
	h0 &= 0x3ffffff
	h1 += c

	g0 := h0 + 5
	c = g0 >> 26
	g0 &= 0x3ffffff
	g1 := h1 + c
	c = g1 >> 26
	g1 &= 0x3ffffff
	g2 := h2 + c
	c = g2 >> 26
	g2 &= 0x3ffffff
	g3 := h3 + c
	c = g3 >> 26
	g3 &= 0x3ffffff
	g4 := h4 + c - (1 << 26)

	mask := (g4 >> 31) - 1
	nmask := ^mask
	h0 = (h0 & nmask) | (g0 & mask)
	h1 = (h1 & nmask) | (g1 & mask)
	h2 = (h2 & nmask) | (g2 & mask)
	h3 = (h3 & nmask) | (g3 & mask)
	h4 = (h4 & nmask) | (g4 & mask)

	f0 := uint64(uint32(h0|(h1<<26))) + uint64(st.pad0)
	f1 := uint64(uint32((h1>>6)|(h2<<20))) + uint64(st.pad1) + (f0 >> 32)
	f2 := uint64(uint32((h2>>12)|(h3<<14))) + uint64(st.pad2) + (f1 >> 32)
	f3 := uint64(uint32((h3>>18)|(h4<<8))) + uint64(st.pad3) + (f2 >> 32)

	store32(tag, 0, uint32(f0))
	store32(tag, 4, uint32(f1))
	store32(tag, 8, uint32(f2))
	store32(tag, 12, uint32(f3))
}

func aeadTag(key, nonce, aad []byte, aadLen int, ct []byte, length int, tag []byte) {
	var block [64]byte
	var lengths [16]byte
	chachaBlock(key, 0, nonce, block[:])
	var st polyState
	polyInit(&st, block[:])
	polyPadded(&st, aad, aadLen)
	polyPadded(&st, ct, length)
	store64(lengths[:], 0, uint64(aadLen))
	store64(lengths[:], 8, uint64(length))
	polyUpdate(&st, lengths[:], 16)
	polyFinish(&st, tag)
}

type cryptoKernels struct {
	key      [32]byte
	nonce    [12]byte
	tag      [16]byte
	expected [16]byte
	aad      []byte
	inBuf    []byte
	outBuf   []byte
}

func (k *cryptoKernels) ensureBuffers(aadLen, length int) {
	if cap(k.aad) < aadLen {
		k.aad = make([]byte, aadLen)
	}
	if cap(k.inBuf) < length {
		k.inBuf = make([]byte, length)
	}
	if cap(k.outBuf) < length {
		k.outBuf = make([]byte, length)
	}
}

func (k *cryptoKernels) seal(_ js.Value, args []js.Value) any {
	aadLen := args[3].Int()
	length := args[5].Int()
	k.ensureBuffers(aadLen, length)

	copyBytesFromJS(k.key[:], args[0])
	copyBytesFromJS(k.nonce[:], args[1])
	aad := k.aad[:aadLen]
	if aadLen > 0 {
		copyBytesFromJS(aad, args[2])
	}
	plain := k.inBuf[:length]
	out := k.outBuf[:length]
	if length > 0 {
		copyBytesFromJS(plain, args[4])
	}

	streamXor(k.key[:], k.nonce[:], plain, length, out)
	aeadTag(k.key[:], k.nonce[:], aad, aadLen, out, length, k.tag[:])

	if length > 0 {
		copyBytesToJS(args[6], out)
	}
	copyBytesToJS(args[7], k.tag[:])
	return length
}

func (k *cryptoKernels) open(_ js.Value, args []js.Value) any {
	aadLen := args[3].Int()
	length := args[5].Int()
	k.ensureBuffers(aadLen, length)

	copyBytesFromJS(k.key[:], args[0])
	copyBytesFromJS(k.nonce[:], args[1])
	aad := k.aad[:aadLen]
	if aadLen > 0 {
		copyBytesFromJS(aad, args[2])
	}
	ct := k.inBuf[:length]
	out := k.outBuf[:length]
	if length > 0 {
		copyBytesFromJS(ct, args[4])
	}
	copyBytesFromJS(k.tag[:], args[6])

	aeadTag(k.key[:], k.nonce[:], aad, aadLen, ct, length, k.expected[:])
	var diff byte
	for i := 0; i < 16; i++ {
		diff |= k.tag[i] ^ k.expected[i]
	}
	if diff != 0 {
		return -1
	}

	streamXor(k.key[:], k.nonce[:], ct, length, out)
	if length > 0 {
		copyBytesToJS(args[7], out)
	}
	return length
}

func main() {
	k := &cryptoKernels{}
	done := make(chan struct{})
	var closeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("seal", js.FuncOf(k.seal))
	obj.Set("open", js.FuncOf(k.open))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)
	<-done
}
