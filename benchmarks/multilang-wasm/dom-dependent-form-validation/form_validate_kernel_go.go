//go:build js && wasm

// dom-dependent-form-validation Go / Wasm (Bundled GC) Track A kernel — exact
// mirror of form_validate_kernel.c & form_validate_kernel.dart.
//
// Generates the frozen 240-action trace from seed 0x2468ace0, validates the 10
// form fields under 5 dependent rules (email, password, confirmPassword, age,
// agreeTerms), writes [totalErrors, activeErrorCount, totalValidations] into
// `resultsJs`, and returns totalErrors (oracle: 449, active=1, validations=240).

package main

import (
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	formFields   = 10
	formFieldCap = 32
	formActions  = 240
)

var (
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	emailSuffix    = [12]byte{'@', 'e', 'x', 'a', 'm', 'p', 'l', 'e', '.', 'c', 'o', 'm'}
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

func copyU32ToJS(dst js.Value, src []uint32) {
	if len(src) == 0 {
		return
	}
	u8 := asUint8Array(dst)
	if u8.Get("byteLength").Int() == 0 {
		return
	}
	srcBytes := unsafe.Slice((*byte)(unsafe.Pointer(&src[0])), len(src)*4)
	js.CopyBytesToJS(u8, srcBytes)
}

type formValidateKernels struct {
	fieldBuf [formFields * formFieldCap]byte
	val      [formFieldCap]byte
	digits   [8]byte
	results  [3]uint32
	seed     uint32
}

func (k *formValidateKernels) randNext() float64 {
	k.seed ^= k.seed << 13
	k.seed ^= uint32(int32(k.seed) >> 17)
	k.seed ^= k.seed << 5
	return float64(k.seed) / 4294967296.0
}

func (k *formValidateKernels) emailValid(base int) bool {
	length := 0
	for k.fieldBuf[base+length] != 0 {
		length++
	}
	if length == 0 {
		return false
	}
	at := -1
	for i := 0; i < length; i++ {
		c := k.fieldBuf[base+i]
		if c == 0x20 || c == 0x09 || c == 0x0a || c == 0x0d {
			return false
		}
		if c == '@' {
			if at >= 0 {
				return false
			}
			at = i
		}
	}
	if at <= 0 || at >= length-1 {
		return false
	}
	dot := -1
	for i := at + 1; i < length; i++ {
		c := k.fieldBuf[base+i]
		if c == '@' {
			return false
		}
		if c == '.' {
			dot = i
		}
	}
	if dot < 0 || dot == at+1 || dot == length-1 {
		return false
	}
	return true
}

func (k *formValidateKernels) parseAge(base int) int {
	i := 0
	for k.fieldBuf[base+i] == 0x20 || k.fieldBuf[base+i] == 0x09 {
		i++
	}
	neg := false
	if k.fieldBuf[base+i] == '-' {
		neg = true
		i++
	}
	n := 0
	anyDigit := false
	for k.fieldBuf[base+i] >= '0' && k.fieldBuf[base+i] <= '9' {
		n = n*10 + int(k.fieldBuf[base+i]-'0')
		anyDigit = true
		i++
	}
	if !anyDigit {
		return -1
	}
	if neg {
		return -n
	}
	return n
}

func (k *formValidateKernels) strLen(base int) int {
	i := 0
	for k.fieldBuf[base+i] != 0 {
		i++
	}
	return i
}

func (k *formValidateKernels) strEqual(aBase, bBase int) bool {
	for i := 0; ; i++ {
		a := k.fieldBuf[aBase+i]
		b := k.fieldBuf[bBase+i]
		if a != b {
			return false
		}
		if a == 0 {
			return true
		}
	}
}

func (k *formValidateKernels) validate() uint32 {
	var errs uint32
	const (
		emailOff    = 0 * formFieldCap
		passwordOff = 1 * formFieldCap
		confirmOff  = 2 * formFieldCap
		ageOff      = 3 * formFieldCap
		termsOff    = 7 * formFieldCap
	)
	if k.fieldBuf[emailOff] != 0 && !k.emailValid(emailOff) {
		errs++
	}
	if k.fieldBuf[passwordOff] != 0 && k.strLen(passwordOff) < 8 {
		errs++
	}
	if k.fieldBuf[confirmOff] != 0 && !k.strEqual(confirmOff, passwordOff) {
		errs++
	}
	if k.fieldBuf[ageOff] != 0 {
		a := k.parseAge(ageOff)
		if a < 0 || a < 18 {
			errs++
		}
	}
	if k.fieldBuf[termsOff] != 0 &&
		!(k.fieldBuf[termsOff] == 't' &&
			k.fieldBuf[termsOff+1] == 'r' &&
			k.fieldBuf[termsOff+2] == 'u' &&
			k.fieldBuf[termsOff+3] == 'e' &&
			k.fieldBuf[termsOff+4] == 0) {
		errs++
	}
	return errs
}

var globalKernel = &formValidateKernels{}

func (k *formValidateKernels) runFormValidateTrace() uint32 {
	k.fieldBuf = [formFields * formFieldCap]byte{}
	k.seed = 0x2468ace0
	var totalErrors uint32
	var totalValidations uint32

	for a := 0; a < formActions; a++ {
		field := int(k.randNext() * 10.0)
		valLenAlpha := 3 + int(k.randNext()*15.0)
		vlen := 0
		for j := 0; j < valLenAlpha; j++ {
			c := int(k.randNext() * 26.0)
			if vlen < formFieldCap-1 {
				k.val[vlen] = byte('a' + c)
				vlen++
			}
		}
		if field == 0 {
			for j := 0; j < 12; j++ {
				if vlen < formFieldCap-1 {
					k.val[vlen] = emailSuffix[j]
					vlen++
				}
			}
		} else if field == 3 {
			age := 15 + int(k.randNext()*50.0)
			vlen = 0
			nb := 0
			x := age
			for {
				k.digits[nb] = byte('0' + (x % 10))
				nb++
				x /= 10
				if x == 0 {
					break
				}
			}
			for j := nb - 1; j >= 0; j-- {
				k.val[vlen] = k.digits[j]
				vlen++
			}
		} else if field == 7 {
			truthy := k.randNext() > 0.5
			vlen = 0
			if truthy {
				k.val[0], k.val[1], k.val[2], k.val[3] = 't', 'r', 'u', 'e'
				vlen = 4
			} else {
				k.val[0], k.val[1], k.val[2], k.val[3], k.val[4] = 'f', 'a', 'l', 's', 'e'
				vlen = 5
			}
		}
		k.randNext() // consume action type
		k.val[vlen] = 0

		dstOff := field * formFieldCap
		cp := 0
		for cp < vlen && cp < formFieldCap-1 {
			k.fieldBuf[dstOff+cp] = k.val[cp]
			cp++
		}
		k.fieldBuf[dstOff+cp] = 0
		totalValidations++
		totalErrors += k.validate()
	}

	active := k.validate()
	k.results[0] = totalErrors
	k.results[1] = active
	k.results[2] = totalValidations
	return totalErrors
}

//go:wasmexport form_validate_trace_staged
func formValidateTraceStaged() uint32 {
	return globalKernel.runFormValidateTrace()
}

//go:wasmexport form_validate_trace_out
func formValidateTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func stageFormValidateTrace(_ js.Value, _ []js.Value) any {
	return nil
}

func (k *formValidateKernels) formValidateTrace(_ js.Value, args []js.Value) any {
	totalErrors := k.runFormValidateTrace()
	copyU32ToJS(args[0], k.results[:])
	return totalErrors
}

func main() {
	done := make(chan struct{})
	var closeOnce sync.Once

	stageFn := js.FuncOf(stageFormValidateTrace)
	legacyFn := js.FuncOf(globalKernel.formValidateTrace)
	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeOnce.Do(func() { close(done) })
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_form_validate_trace", stageFn)
	obj.Set("form_validate_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
