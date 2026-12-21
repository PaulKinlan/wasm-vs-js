//go:build js && wasm

// audio-webaudio-effects-v1 Go (GOOS=js GOARCH=wasm) Track A kernel — exact
// mirror of audio_dsp_kernel.c / audio_dsp_kernel.dart.
//
// Stereo 48 kHz biquad -> envelope follower + soft-knee compressor -> 16-tap
// FIR convolution over the reduced 48,000-frame fixture (48,015 output frames)
// in strict IEEE-754 float32 arithmetic.
package main

import (
	"math"
	"syscall/js"
	"unsafe"
)

const (
	dspFrames       = 48000
	dspBlockFrames  = 128
	dspIRLength     = 16
	dspOutputFrames = 48015
	dspResultWords  = 5

	b0              float32 = 0.206572083826147
	b1              float32 = 0.413144167652294
	b2              float32 = 0.206572083826147
	a1              float32 = -0.369527377351241
	a2              float32 = 0.195815712655833
	threshold       float32 = 0.25
	knee            float32 = 0.1
	ratioReciprocal float32 = 0.25
	attack          float32 = 0.9
	release         float32 = 0.9995
)

var (
	irTaps = [dspIRLength]float32{
		0.625,
		-0.1875,
		0.140625,
		0.10546875,
		-0.0791015625,
		0.059326171875,
		-0.04449462890625,
		0.0333709716796875,
		-0.025028228759765625,
		0.01877117156982422,
		-0.014078378677368164,
		0.010558784008026123,
		-0.007919088006019592,
		0.005939316004514694,
		-0.004454487003386021,
		0.0033408652525395155,
	}

	halfKnee = knee * float32(0.5)
	lowKnee  = threshold - halfKnee
	highKnee = threshold + halfKnee

	leftIn   [dspFrames]float32
	rightIn  [dspFrames]float32
	leftOut  [dspOutputFrames]float32
	rightOut [dspOutputFrames]float32
	outMem   [dspOutputFrames * 2]float32

	// The staged array the kernel writes its four counters and the digest to.
	dspResults []uint32

	uint8ArrayCtor js.Value
)

type channelState struct {
	z1       float32
	z2       float32
	envelope float32
	history  [dspIRLength]float32
	cursor   int
}

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func u32AsBytes(s []uint32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
}

func f32Abs(x float32) float32 {
	return math.Float32frombits(math.Float32bits(x) & 0x7fffffff)
}

func compressorGain(envelope float32) float32 {
	if envelope <= lowKnee {
		return float32(1.0)
	}
	over := envelope - threshold
	target := threshold + over*ratioReciprocal
	hardGain := target / envelope
	if envelope >= highKnee {
		return hardGain
	}
	t := (envelope - lowKnee) / knee
	mix := t * t
	effective := envelope + mix*(target-envelope)
	return effective / envelope
}

func convolveSample(compressed float32, output []float32, outIdx int, state *channelState) {
	state.history[state.cursor] = compressed
	var sum float32
	histIdx := state.cursor
	for tap := 0; tap < dspIRLength; tap++ {
		sum += state.history[histIdx] * irTaps[tap]
		if histIdx == 0 {
			histIdx = dspIRLength - 1
		} else {
			histIdx--
		}
	}
	output[outIdx] = sum
	state.cursor++
	if state.cursor == dspIRLength {
		state.cursor = 0
	}
}

func processBlock(input []float32, offset, frames int, output []float32, state *channelState) {
	for i := 0; i < frames; i++ {
		sample := input[offset+i]
		filtered := b0*sample + state.z1
		state.z1 = (b1*sample - a1*filtered) + state.z2
		state.z2 = b2*sample - a2*filtered

		magnitude := f32Abs(filtered)
		coeff := release
		if magnitude > state.envelope {
			coeff = attack
		}
		state.envelope = coeff*state.envelope + (float32(1.0)-coeff)*magnitude

		gain := compressorGain(state.envelope)
		convolveSample(filtered*gain, output, offset+i, state)
	}
}

// stageAudioDsp allocates the array the kernel writes its counters and the
// digest to. The harness calls it once, before timing, the way a
// linear-memory module has that block laid out in its memory. The kernel has
// no input array (it generates the fixture itself on every call), so nothing
// is copied in, and nothing of the argument is used: the block always holds
// dspResultWords entries.
func stageAudioDsp(_ js.Value) { // resultsJs
	dspResults = make([]uint32, dspResultWords)
}

// audioDspStaged is the timed entry point: the kernel on the staged counter
// block. It is a Wasm export, which the page calls directly, like a C export.
// A function published through js.FuncOf is dispatched through wasm_exec.js
// and the Go scheduler on every call; only the entry points that run once go
// that way. The kernel regenerates its input and resets its state on every
// call, so nothing is restored.
//
//go:wasmexport audio_dsp_staged
func audioDspStaged() uint32 {
	return audioDsp(dspResults)
}

// readAudioDspOut copies the counters and the digest of the last run to the
// caller, for the output check.
func readAudioDspOut(resultsJs js.Value) {
	js.CopyBytesToJS(asUint8Array(resultsJs), u32AsBytes(dspResults))
}

// audioDsp is the kernel, a mirror of audio_dsp_kernel.c. results is the
// block the C kernel has at RES_OFFSET.
func audioDsp(results []uint32) uint32 {
	var blockInvocations uint32
	var stateCarryBoundaries uint32
	var tailFlushInvocations uint32
	var tailFlushFrames uint32

	// 1. Generate fixture
	leftIn[0] = 1.0
	rightIn[0] = -0.75
	for i := 1; i < dspFrames; i++ {
		if i < 12000 {
			leftIn[i] = 0.10000000149011612
			rightIn[i] = -0.07500000298023224
		} else if i < 24000 {
			leftIn[i] = 0.25
			rightIn[i] = -0.1875
		} else if i < 36000 {
			leftIn[i] = 0.30000001192092896
			rightIn[i] = -0.22499999403953552
		} else {
			leftIn[i] = -0.20000000298023224
			rightIn[i] = 0.15000000596046448
		}
	}

	// 2. Process Left
	var stateL channelState
	blocks := 0
	for offset := 0; offset < dspFrames; offset += dspBlockFrames {
		frames := dspFrames - offset
		if frames > dspBlockFrames {
			frames = dspBlockFrames
		}
		if blocks > 0 {
			stateCarryBoundaries++
		}
		processBlock(leftIn[:], offset, frames, leftOut[:], &stateL)
		blocks++
		blockInvocations++
	}
	for tail := 0; tail < dspIRLength-1; tail++ {
		convolveSample(0, leftOut[:], dspFrames+tail, &stateL)
	}
	tailFlushInvocations++
	tailFlushFrames += dspIRLength - 1

	// 3. Process Right
	var stateR channelState
	blocks = 0
	for offset := 0; offset < dspFrames; offset += dspBlockFrames {
		frames := dspFrames - offset
		if frames > dspBlockFrames {
			frames = dspBlockFrames
		}
		if blocks > 0 {
			stateCarryBoundaries++
		}
		processBlock(rightIn[:], offset, frames, rightOut[:], &stateR)
		blocks++
		blockInvocations++
	}
	for tail := 0; tail < dspIRLength-1; tail++ {
		convolveSample(0, rightOut[:], dspFrames+tail, &stateR)
	}
	tailFlushInvocations++
	tailFlushFrames += dspIRLength - 1

	// 4. Interleave & write to outMem (normalize -0.0 to +0.0)
	for i := 0; i < dspOutputFrames; i++ {
		l := leftOut[i]
		if l == 0 {
			l = 0
		}
		r := rightOut[i]
		if r == 0 {
			r = 0
		}
		outMem[i*2] = l
		outMem[i*2+1] = r
	}

	// 5. Compute FNV-1a over little-endian f32 output bytes
	outBytes := unsafe.Slice((*byte)(unsafe.Pointer(&outMem[0])), dspOutputFrames*8)
	fnv := uint32(0x811c9dc5)
	for _, b := range outBytes {
		fnv = (fnv ^ uint32(b)) * 0x01000193
	}

	results[0] = blockInvocations
	results[1] = stateCarryBoundaries
	results[2] = tailFlushInvocations
	results[3] = tailFlushFrames
	results[4] = fnv
	return fnv
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	// audio_dsp stages, runs and reads back in one call, for callers that
	// pass their array along. Nothing times it.
	audioDspFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageAudioDsp(args[0])
		fnv := audioDspStaged()
		readAudioDspOut(args[0])
		return fnv
	})
	stageAudioDspFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageAudioDsp(args[0])
		return nil
	})
	readAudioDspOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readAudioDspOut(args[0])
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !closed {
			closed = true
			close(done)
		}
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("audio_dsp", audioDspFn)
	obj.Set("stage_audio_dsp", stageAudioDspFn)
	obj.Set("read_audio_dsp_out", readAudioDspOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	audioDspFn.Release()
	stageAudioDspFn.Release()
	readAudioDspOutFn.Release()
	disposeFn.Release()
}
