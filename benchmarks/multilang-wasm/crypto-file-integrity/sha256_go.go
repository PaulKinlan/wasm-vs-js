//go:build js && wasm

// crypto-file-integrity Go / Wasm (Bundled GC) Track A kernel — mirrors
// benchmarks/multilang-wasm/crypto-file-integrity/sha256.c & sha256.dart
// exactly: FIPS-180-4 64-round compression, block buffering, u64 bit length,
// bit-identical 32-byte digest.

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

var kSha256 = [64]uint32{
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
}

func rotr(x uint32, n uint) uint32 {
	return (x >> n) | (x << (32 - n))
}

type sha256Kernels struct {
	state    [8]uint32
	block    [64]byte
	blockLen int
	totalLen uint64
	out      [32]byte
}

var (
	// The hash state the entry points work on, as the statics of sha256.c.
	hasher sha256Kernels

	// The staged input.
	sha256Input []byte
)

func (k *sha256Kernels) compress() {
	var w [64]uint32
	for i := 0; i < 16; i++ {
		j := i * 4
		w[i] = uint32(k.block[j])<<24 | uint32(k.block[j+1])<<16 | uint32(k.block[j+2])<<8 | uint32(k.block[j+3])
	}
	for i := 16; i < 64; i++ {
		x := w[i-15]
		y := w[i-2]
		s0 := rotr(x, 7) ^ rotr(x, 18) ^ (x >> 3)
		s1 := rotr(y, 17) ^ rotr(y, 19) ^ (y >> 10)
		w[i] = w[i-16] + s0 + w[i-7] + s1
	}
	a, b, c, d := k.state[0], k.state[1], k.state[2], k.state[3]
	e, f, g, h := k.state[4], k.state[5], k.state[6], k.state[7]
	for i := 0; i < 64; i++ {
		s1 := rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
		ch := (e & f) ^ (^e & g)
		t1 := h + s1 + ch + kSha256[i] + w[i]
		s0 := rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
		maj := (a & b) ^ (a & c) ^ (b & c)
		t2 := s0 + maj
		h = g
		g = f
		f = e
		e = d + t1
		d = c
		c = b
		b = a
		a = t1 + t2
	}
	k.state[0] += a
	k.state[1] += b
	k.state[2] += c
	k.state[3] += d
	k.state[4] += e
	k.state[5] += f
	k.state[6] += g
	k.state[7] += h
}

// reset is the kernel's sha256_reset, a mirror of sha256.c.
func (k *sha256Kernels) reset() {
	k.state = [8]uint32{
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
		0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
	}
	k.blockLen = 0
	k.totalLen = 0
}

// update is the kernel's sha256_update, a mirror of sha256.c: the slice is
// the data pointer and its length.
func (k *sha256Kernels) update(data []byte) {
	length := len(data)
	if length <= 0 {
		return
	}
	k.totalLen += uint64(length)
	offset := 0
	for offset < length {
		take := 64 - k.blockLen
		if take > length-offset {
			take = length - offset
		}
		copy(k.block[k.blockLen:k.blockLen+take], data[offset:offset+take])
		k.blockLen += take
		offset += take
		if k.blockLen == 64 {
			k.compress()
			k.blockLen = 0
		}
	}
}

// finish is the kernel's sha256_finish, a mirror of sha256.c: it leaves the
// digest in k.out.
func (k *sha256Kernels) finish() {
	bitLen := k.totalLen * 8
	k.block[k.blockLen] = 0x80
	k.blockLen++
	if k.blockLen > 56 {
		for k.blockLen < 64 {
			k.block[k.blockLen] = 0
			k.blockLen++
		}
		k.compress()
		k.blockLen = 0
	}
	for k.blockLen < 56 {
		k.block[k.blockLen] = 0
		k.blockLen++
	}
	for i := 0; i < 8; i++ {
		k.block[63-i] = byte(bitLen >> (uint(i) * 8))
	}
	k.compress()
	for i := 0; i < 8; i++ {
		x := k.state[i]
		k.out[i*4] = byte(x >> 24)
		k.out[i*4+1] = byte(x >> 16)
		k.out[i*4+2] = byte(x >> 8)
		k.out[i*4+3] = byte(x)
	}
}

// stageSha256Update copies the input into Go memory. The harness calls it
// once, before timing, the way it writes the input into a linear-memory
// module.
func stageSha256Update(dataJs js.Value, length int) {
	if length < 0 {
		length = 0
	}
	if cap(sha256Input) < length {
		sha256Input = make([]byte, length)
	}
	sha256Input = sha256Input[:length]
	u8 := asUint8Array(dataJs)
	if u8.Get("byteLength").Int() > 0 {
		js.CopyBytesToGo(sha256Input, u8)
	}
}

// sha256ResetStaged, sha256UpdateStaged and sha256FinishStaged are the timed
// entry points. They are Wasm exports, which the page calls directly and in
// the same sequence as the exports of a linear-memory module: reset, update
// per chunk, finish. A function published through js.FuncOf is dispatched
// through wasm_exec.js and the Go scheduler on every call; only the entry
// points that run once go that way.
//
//go:wasmexport sha256_reset_staged
func sha256ResetStaged() {
	hasher.reset()
}

// sha256UpdateStaged hashes one chunk of the staged input. The page passes
// the chunk's offset and length, as it passes a pointer and a length to a
// linear-memory module.
//
//go:wasmexport sha256_update_staged
func sha256UpdateStaged(offset, length uint32) {
	hasher.update(sha256Input[offset : offset+length])
}

//go:wasmexport sha256_finish_staged
func sha256FinishStaged() {
	hasher.finish()
}

// readSha256FinishOut copies the last digest to the caller, for the output
// check.
func readSha256FinishOut(outJs js.Value) {
	u8 := asUint8Array(outJs)
	if u8.Get("byteLength").Int() > 0 {
		js.CopyBytesToJS(u8, hasher.out[:])
	}
}

func main() {
	done := make(chan struct{})
	var closeOnce sync.Once

	// sha256_reset, sha256_update and sha256_finish stage, run and read back
	// in one call, for callers that pass their arrays along. Nothing times
	// them.
	resetFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		sha256ResetStaged()
		return nil
	})
	updateFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageSha256Update(args[0], args[1].Int())
		sha256UpdateStaged(0, uint32(len(sha256Input)))
		return nil
	})
	stageUpdateFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		stageSha256Update(args[0], args[1].Int())
		return nil
	})
	finishFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		sha256FinishStaged()
		readSha256FinishOut(args[0])
		return nil
	})
	readFinishOutFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		readSha256FinishOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("sha256_reset", resetFn)
	obj.Set("sha256_update", updateFn)
	obj.Set("stage_sha256_update", stageUpdateFn)
	obj.Set("sha256_finish", finishFn)
	obj.Set("read_sha256_finish_out", readFinishOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
	resetFn.Release()
	updateFn.Release()
	stageUpdateFn.Release()
	finishFn.Release()
	readFinishOutFn.Release()
	disposeFn.Release()
}
