// Self-hosted C-to-Wasm batch compiler Go (GOOS=js GOARCH=wasm) Track A kernel
// — exact mirror of c_to_wasm_kernel.dart / c_to_wasm_kernel.c.

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	maxExprBytes = 2048
	maxModBytes  = 4096
)

var (
	uint8ArrayCtor = js.Global().Get("Uint8Array")

	litInc    = []byte("#include \"fixture.h\"\n")
	litDef    = []byte("#define BASE ")
	litInt    = []byte("int")
	litTest   = []byte("test")
	litVoid   = []byte("void")
	litReturn = []byte("return")
	litBase   = []byte("BASE")

	wasmMagic  = []byte{0, 97, 115, 109, 1, 0, 0, 0}
	wasmType   = []byte{1, 5, 1, 0x60, 0, 1, 0x7f}
	wasmFunc   = []byte{3, 2, 1, 0}
	wasmExport = []byte{7, 8, 1, 4, 0x74, 0x65, 0x73, 0x74, 0, 0}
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

func isSpace(c byte) bool {
	return c == 9 || c == 10 || c == 13 || c == 32
}

func isAlpha(c byte) bool {
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
}

func isDigit(c byte) bool {
	return c >= 48 && c <= 57
}

func isAscii(c byte) bool {
	return c == 9 || c == 10 || c == 13 || (c >= 32 && c <= 126)
}

func bytesEqualAt(a []byte, aOff int, b []byte) bool {
	for i := 0; i < len(b); i++ {
		if a[aOff+i] != b[i] {
			return false
		}
	}
	return true
}

func putUleb(out []byte, pos int, value int) int {
	p := pos
	v := uint32(value)
	for {
		b := byte(v & 0x7F)
		v >>= 7
		if v != 0 {
			b |= 0x80
		}
		out[p] = b
		p++
		if v == 0 {
			break
		}
	}
	return p
}

func putBytes(out []byte, pos int, src []byte, count int) int {
	copy(out[pos:pos+count], src[:count])
	return pos + count
}

func readU32le(b []byte, p int) uint32 {
	return uint32(b[p]) |
		(uint32(b[p+1]) << 8) |
		(uint32(b[p+2]) << 16) |
		(uint32(b[p+3]) << 24)
}

type cToWasmKernel struct {
	expr   [maxExprBytes]byte
	mod    [maxModBytes]byte
	batch  []byte
	outBuf []byte

	src     []byte
	srcOff  int
	srcLen  int
	pos     int
	base    uint32
	exprLen int
	tokens  uint32
	ast     uint32
	insns   uint32
	err     int
	val     uint32
}

func (k *cToWasmKernel) skipWs() {
	for k.pos < k.srcLen && isSpace(k.src[k.srcOff+k.pos]) {
		k.pos++
	}
}

func (k *cToWasmKernel) consumeChar(c byte) bool {
	k.skipWs()
	if k.pos >= k.srcLen || k.src[k.srcOff+k.pos] != c {
		return false
	}
	k.pos++
	k.tokens++
	return true
}

func (k *cToWasmKernel) consumePair(a, b byte) bool {
	k.skipWs()
	if k.pos+1 >= k.srcLen || k.src[k.srcOff+k.pos] != a || k.src[k.srcOff+k.pos+1] != b {
		return false
	}
	k.pos += 2
	k.tokens++
	return true
}

func (k *cToWasmKernel) consumeWord(word []byte) bool {
	k.skipWs()
	n := len(word)
	if k.pos+n > k.srcLen || !bytesEqualAt(k.src, k.srcOff+k.pos, word) {
		return false
	}
	if k.pos+n < k.srcLen {
		next := k.src[k.srcOff+k.pos+n]
		if isAlpha(next) || isDigit(next) {
			return false
		}
	}
	k.pos += n
	k.tokens++
	return true
}

func (k *cToWasmKernel) emitByte(v byte) {
	if k.exprLen < maxExprBytes {
		k.expr[k.exprLen] = v
		k.exprLen++
	} else {
		k.err = -20
	}
}

func (k *cToWasmKernel) emitSleb(value uint32) {
	v := int32(value)
	for {
		b := byte(v & 0x7F)
		v >>= 7
		sign := (b & 0x40) != 0
		more := !((v == 0 && !sign) || (v == -1 && sign))
		if more {
			b |= 0x80
		}
		k.emitByte(b)
		if !more {
			break
		}
	}
}

func (k *cToWasmKernel) emitConst(value uint32) {
	k.emitByte(0x41)
	k.emitSleb(value)
	k.ast++
	k.insns++
}

func (k *cToWasmKernel) parsePrimary() bool {
	k.skipWs()
	if k.consumeChar(40) {
		if !k.parseOr() || !k.consumeChar(41) {
			return false
		}
		return true
	}
	if k.consumeChar(45) {
		k.emitByte(0x41)
		k.emitByte(0x00)
		k.insns++
		if !k.parsePrimary() {
			return false
		}
		k.emitByte(0x6B)
		k.ast++
		k.insns++
		k.val = -k.val
		return true
	}
	if k.pos < k.srcLen && isDigit(k.src[k.srcOff+k.pos]) {
		var parsed uint32
		for k.pos < k.srcLen && isDigit(k.src[k.srcOff+k.pos]) {
			digit := uint32(k.src[k.srcOff+k.pos] - 48)
			k.pos++
			if parsed > 214748364 || (parsed == 214748364 && digit > 7) {
				return false
			}
			parsed = parsed*10 + digit
		}
		k.tokens++
		k.emitConst(parsed)
		k.val = parsed
		return true
	}
	if k.consumeWord(litBase) {
		k.emitConst(k.base)
		k.val = k.base
		return true
	}
	return false
}

func (k *cToWasmKernel) parseMul() bool {
	if !k.parsePrimary() {
		return false
	}
	acc := k.val
	for k.consumeChar(42) {
		if !k.parsePrimary() {
			return false
		}
		k.emitByte(0x6C)
		k.ast++
		k.insns++
		acc *= k.val
	}
	k.val = acc
	return true
}

func (k *cToWasmKernel) parseAdd() bool {
	if !k.parseMul() {
		return false
	}
	acc := k.val
	for {
		k.skipWs()
		if k.pos >= k.srcLen {
			break
		}
		op := k.src[k.srcOff+k.pos]
		if op != 43 && op != 45 {
			break
		}
		k.pos++
		k.tokens++
		if !k.parseMul() {
			return false
		}
		if op == 43 {
			k.emitByte(0x6A)
			acc += k.val
		} else {
			k.emitByte(0x6B)
			acc -= k.val
		}
		k.ast++
		k.insns++
	}
	k.val = acc
	return true
}

func (k *cToWasmKernel) parseShift() bool {
	if !k.parseAdd() {
		return false
	}
	acc := k.val
	for {
		var opcode byte
		if k.consumePair(60, 60) {
			opcode = 0x74
		} else if k.consumePair(62, 62) {
			opcode = 0x75
		} else {
			break
		}
		if !k.parseAdd() || k.val >= 32 {
			return false
		}
		k.emitByte(opcode)
		k.ast++
		k.insns++
		if opcode == 0x74 {
			acc <<= k.val
		} else {
			acc = uint32(int32(acc) >> k.val)
		}
	}
	k.val = acc
	return true
}

func (k *cToWasmKernel) parseAnd() bool {
	if !k.parseShift() {
		return false
	}
	acc := k.val
	for k.consumeChar(38) {
		if !k.parseShift() {
			return false
		}
		k.emitByte(0x71)
		k.ast++
		k.insns++
		acc &= k.val
	}
	k.val = acc
	return true
}

func (k *cToWasmKernel) parseXor() bool {
	if !k.parseAnd() {
		return false
	}
	acc := k.val
	for k.consumeChar(94) {
		if !k.parseAnd() {
			return false
		}
		k.emitByte(0x73)
		k.ast++
		k.insns++
		acc ^= k.val
	}
	k.val = acc
	return true
}

func (k *cToWasmKernel) parseOr() bool {
	if !k.parseXor() {
		return false
	}
	acc := k.val
	for k.consumeChar(124) {
		if !k.parseXor() {
			return false
		}
		k.emitByte(0x72)
		k.ast++
		k.insns++
		acc |= k.val
	}
	k.val = acc
	return true
}

func (k *cToWasmKernel) compileOne(batch []byte, srcOff, srcLen, hdrOff, hdrLen int) int {
	k.err = 0
	k.exprLen = 0
	k.tokens = 0
	k.ast = 2
	k.insns = 0

	for i := 0; i < srcLen; i++ {
		if !isAscii(batch[srcOff+i]) {
			return -9
		}
	}
	if srcLen < 21 || !bytesEqualAt(batch, srcOff, litInc) {
		return -1
	}
	for i := 0; i < hdrLen; i++ {
		if !isAscii(batch[hdrOff+i]) {
			return -10
		}
	}
	if hdrLen < 15 || !bytesEqualAt(batch, hdrOff, litDef) || batch[hdrOff+hdrLen-1] != 10 {
		return -2
	}

	hp := 13
	negative := false
	if batch[hdrOff+hp] == 45 {
		negative = true
		hp++
	}
	if hp >= hdrLen-1 || !isDigit(batch[hdrOff+hp]) {
		return -3
	}
	var base int64
	maxLast := int64(7)
	if negative {
		maxLast = 8
	}
	for hp < hdrLen-1 && isDigit(batch[hdrOff+hp]) {
		digit := int64(batch[hdrOff+hp] - 48)
		hp++
		if base > 214748364 || (base == 214748364 && digit > maxLast) {
			return -4
		}
		base = base*10 + digit
	}
	if hp != hdrLen-1 {
		return -5
	}
	if negative {
		k.base = uint32(-base)
	} else {
		k.base = uint32(base)
	}

	k.src = batch
	k.srcOff = srcOff + 21
	k.srcLen = srcLen - 21
	k.pos = 0

	if !k.consumeWord(litInt) ||
		!k.consumeWord(litTest) ||
		!k.consumeChar(40) ||
		!k.consumeWord(litVoid) ||
		!k.consumeChar(41) ||
		!k.consumeChar(123) ||
		!k.consumeWord(litReturn) ||
		!k.parseOr() ||
		!k.consumeChar(59) ||
		!k.consumeChar(125) {
		return -6
	}
	k.skipWs()
	if k.pos != k.srcLen || k.err != 0 {
		return -7
	}

	bodyLen := 1 + k.exprLen + 1
	bodyLebLen := 2
	if bodyLen < 128 {
		bodyLebLen = 1
	}
	codePayloadLen := 1 + bodyLebLen + bodyLen
	payloadLebLen := 2
	if codePayloadLen < 128 {
		payloadLebLen = 1
	}
	total := 8 + 7 + 4 + 10 + 1 + payloadLebLen + codePayloadLen
	if maxModBytes < total {
		return -8
	}

	p := 0
	p = putBytes(k.mod[:], p, wasmMagic, 8)
	p = putBytes(k.mod[:], p, wasmType, 7)
	p = putBytes(k.mod[:], p, wasmFunc, 4)
	p = putBytes(k.mod[:], p, wasmExport, 10)
	k.mod[p] = 10
	p++
	p = putUleb(k.mod[:], p, codePayloadLen)
	k.mod[p] = 1
	p++
	p = putUleb(k.mod[:], p, bodyLen)
	k.mod[p] = 0
	p++
	p = putBytes(k.mod[:], p, k.expr[:], k.exprLen)
	k.mod[p] = 0x0B
	p++
	return p
}

var (
	cToWasmInst      = &cToWasmKernel{}
	stagedBatchLen   int
	stagedOutCap     int
	stagedOutPos     int
	stagedCToWasmRes [6]uint32
)

func (k *cToWasmKernel) stageCToWasmCompile(
	batchJs js.Value,
	batchLen int,
	outputJs js.Value,
	_ js.Value,
) {
	stagedBatchLen = batchLen
	if batchLen > 0 {
		if cap(k.batch) < batchLen {
			k.batch = make([]byte, batchLen)
		} else {
			k.batch = k.batch[:batchLen]
		}
		js.CopyBytesToGo(k.batch, batchJs)
	}
	outCap := outputJs.Length()
	stagedOutCap = outCap
	if cap(k.outBuf) < outCap {
		k.outBuf = make([]byte, outCap)
	} else {
		k.outBuf = k.outBuf[:outCap]
	}
	stagedOutPos = 0
}

//go:wasmexport c_to_wasm_compile_staged
func cToWasmCompileStagedExport() int32 {
	return int32(cToWasmInst.cToWasmCompileStaged())
}

func (k *cToWasmKernel) cToWasmCompileStaged() int {
	batchLen := stagedBatchLen
	if batchLen < 4 {
		return -100
	}
	outCap := stagedOutCap
	batch := k.batch
	count := int(readU32le(batch, 0))
	pos := 4
	outPos := 0
	var totalTokens uint32
	var totalAst uint32
	var totalInsns uint32
	var fnv uint32 = 0x811c9dc5

	for idx := 0; idx < count; idx++ {
		if pos+8 > batchLen {
			return -101
		}
		srcLen := int(readU32le(batch, pos))
		hdrLen := int(readU32le(batch, pos+4))
		pos += 8
		if pos+srcLen+hdrLen > batchLen {
			return -102
		}
		srcOff := pos
		hdrOff := pos + srcLen
		pos += srcLen + hdrLen

		modLen := k.compileOne(batch, srcOff, srcLen, hdrOff, hdrLen)
		if modLen <= 0 {
			return modLen
		}
		if outPos+modLen > outCap {
			return -103
		}
		for i := 0; i < modLen; i++ {
			b := k.mod[i]
			k.outBuf[outPos] = b
			outPos++
			fnv = (fnv ^ uint32(b)) * 0x01000193
		}
		totalTokens += k.tokens
		totalAst += k.ast
		totalInsns += k.insns
	}

	stagedOutPos = outPos
	stagedCToWasmRes = [6]uint32{
		uint32(count),
		uint32(outPos),
		totalTokens,
		totalAst,
		totalInsns,
		fnv,
	}
	return outPos
}

func (k *cToWasmKernel) readCToWasmCompileOut(outputJs js.Value, resultsJs js.Value) {
	if stagedOutPos > 0 {
		js.CopyBytesToJS(outputJs, k.outBuf[:stagedOutPos])
	}
	copyU32ToJS(resultsJs, stagedCToWasmRes[:])
}

func (k *cToWasmKernel) cToWasmCompile(
	batchJs js.Value,
	batchLen int,
	outputJs js.Value,
	resultsJs js.Value,
) int {
	k.stageCToWasmCompile(batchJs, batchLen, outputJs, resultsJs)
	outPos := k.cToWasmCompileStaged()
	if outPos > 0 {
		k.readCToWasmCompileOut(outputJs, resultsJs)
	}
	return outPos
}

func main() {
	done := make(chan struct{})
	disposed := false
	kernel := cToWasmInst

	obj := js.Global().Get("Object").New()
	obj.Set("stage_c_to_wasm_compile", js.FuncOf(func(this js.Value, args []js.Value) any {
		kernel.stageCToWasmCompile(args[0], args[1].Int(), args[2], args[3])
		return nil
	}))
	obj.Set("read_c_to_wasm_compile_out", js.FuncOf(func(this js.Value, args []js.Value) any {
		kernel.readCToWasmCompileOut(args[0], args[1])
		return nil
	}))
	obj.Set("c_to_wasm_compile", js.FuncOf(func(this js.Value, args []js.Value) any {
		return kernel.cToWasmCompile(args[0], args[1].Int(), args[2], args[3])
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
