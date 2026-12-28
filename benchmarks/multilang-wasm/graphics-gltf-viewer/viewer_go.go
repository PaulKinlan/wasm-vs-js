//go:build js && wasm

// graphics-gltf-viewer Go / Wasm (Track A) kernel — exact mirror of
// viewer.dart and viewer.c.
//
// Validates the pinned Avocado.gltf JSON fixture (exact RFC 8259 parser +
// length/FNV-1a check), runs the 600-frame fixed-point animation, triangle
// picking, and 96x96 software rasterization, and writes the 22,137,712-byte
// controlled output block into an internal buffer exposed via `output_bytes()`.
//
// The JSON, the mesh, the texture and the animation table are copied into Go
// memory before timing (stage_validate_gltf, stage_run), as the linear-memory
// variants run on a copy in their memory; the harness then times the Wasm
// exports validate_gltf_staged and run_staged, which take no arguments.

package main

import (
	"encoding/binary"
	"syscall/js"
	"unsafe"
)

const (
	viewerFrames          = 600
	viewerWidth           = 96
	viewerHeight          = 96
	viewerRetainedFrames  = 600
	viewerHeaderWords     = 28
	viewerFrameWords      = 8
	viewerRotScale        = 1048576
	viewerNormalScale     = 32767
	viewerFixtureBytes    = 3083
	viewerFixtureFnv1a    = 0xea7d57a4
	viewerFramePixelBytes = viewerWidth * viewerHeight * 4
	viewerPixelBaseOffset = (viewerHeaderWords + viewerFrames*viewerFrameWords) * 4
	viewerOutputBytes     = viewerPixelBaseOffset + viewerRetainedFrames*viewerFramePixelBytes
)

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

func viewerHashWord(h, v uint32) uint32 {
	return (h ^ v) * 16777619
}

func viewerEdge(ax, ay, bx, by, px, py int64) int64 {
	return (px-ax)*(by-ay) - (py-ay)*(bx-ax)
}

func viewerIsPick(f int) bool {
	return f >= 25 && f <= 575 && ((f-25)%50) == 0
}

func viewerMin3(a, b, c int32) int32 {
	m := a
	if b < m {
		m = b
	}
	if c < m {
		m = c
	}
	return m
}

func viewerMax3(a, b, c int32) int32 {
	m := a
	if b > m {
		m = b
	}
	if c > m {
		m = c
	}
	return m
}

type viewerKernel struct {
	jsonBuf []byte
	jp      int
	jend    int
	jdepth  int

	sx          []int32
	sy          []int32
	sz          []int32
	rny         []int32
	depthbuf    [viewerWidth * viewerHeight]int32
	framePixels [viewerFramePixelBytes]byte
	out         []byte
}

func newViewerKernel() *viewerKernel {
	return &viewerKernel{
		out: make([]byte, viewerOutputBytes),
	}
}

var (
	// What the entry points work on besides their inputs, as viewer.c has it
	// at fixed places in its heap: the parser state, the scratch arrays and
	// the output block.
	viewer = newViewerKernel()

	// The staged JSON and the length validate_gltf was given.
	viewerGltf    = make([]byte, 4096)
	viewerGltfLen int

	// The staged mesh, texture and animation table, and the numbers run was
	// given.
	viewerPos                []int32
	viewerNorm               []int32
	viewerUv                 []int32
	viewerInd                []uint32
	viewerTexture            [64 * 64 * 4]byte
	viewerAnim               [viewerFrames * 3]int32
	viewerVertexCount        int
	viewerIndexCount         int
	viewerDecoderAllocations uint32
	viewerDecoderApiCalls    uint32
	viewerDecoderBoundaries  uint32
)

// --- RFC 8259 JSON validator (mirrors viewer.dart / viewer.c) --------------

func (k *viewerKernel) jsonWs() {
	for k.jp < k.jend {
		c := k.jsonBuf[k.jp]
		if c == 0x20 || c == 0x0a || c == 0x0d || c == 0x09 {
			k.jp++
		} else {
			break
		}
	}
}

func viewerJsonHex(c byte) bool {
	return (c >= 0x30 && c <= 0x39) ||
		(c >= 0x61 && c <= 0x66) ||
		(c >= 0x41 && c <= 0x46)
}

func (k *viewerKernel) jsonString() bool {
	if k.jp >= k.jend || k.jsonBuf[k.jp] != 0x22 {
		return false
	}
	k.jp++
	for k.jp < k.jend {
		c := k.jsonBuf[k.jp]
		k.jp++
		if c == 0x22 {
			return true
		}
		if c < 0x20 {
			return false
		}
		if c == 0x5c {
			if k.jp >= k.jend {
				return false
			}
			c = k.jsonBuf[k.jp]
			k.jp++
			if c == 0x75 {
				for i := 0; i < 4; i++ {
					if k.jp >= k.jend {
						return false
					}
					hc := k.jsonBuf[k.jp]
					k.jp++
					if !viewerJsonHex(hc) {
						return false
					}
				}
			} else if !(c == 0x22 ||
				c == 0x5c ||
				c == 0x2f ||
				c == 0x62 ||
				c == 0x66 ||
				c == 0x6e ||
				c == 0x72 ||
				c == 0x74) {
				return false
			}
		}
	}
	return false
}

func (k *viewerKernel) jsonNumber() bool {
	start := k.jp
	if k.jp < k.jend && k.jsonBuf[k.jp] == 0x2d {
		k.jp++
	}
	if k.jp >= k.jend {
		return false
	}
	if k.jsonBuf[k.jp] == 0x30 {
		k.jp++
	} else {
		if k.jsonBuf[k.jp] < 0x31 || k.jsonBuf[k.jp] > 0x39 {
			return false
		}
		for k.jp < k.jend && k.jsonBuf[k.jp] >= 0x30 && k.jsonBuf[k.jp] <= 0x39 {
			k.jp++
		}
	}
	if k.jp < k.jend && k.jsonBuf[k.jp] == 0x2e {
		k.jp++
		if k.jp >= k.jend || k.jsonBuf[k.jp] < 0x30 || k.jsonBuf[k.jp] > 0x39 {
			return false
		}
		for k.jp < k.jend && k.jsonBuf[k.jp] >= 0x30 && k.jsonBuf[k.jp] <= 0x39 {
			k.jp++
		}
	}
	if k.jp < k.jend && (k.jsonBuf[k.jp] == 0x65 || k.jsonBuf[k.jp] == 0x45) {
		k.jp++
		if k.jp < k.jend && (k.jsonBuf[k.jp] == 0x2b || k.jsonBuf[k.jp] == 0x2d) {
			k.jp++
		}
		if k.jp >= k.jend || k.jsonBuf[k.jp] < 0x30 || k.jsonBuf[k.jp] > 0x39 {
			return false
		}
		for k.jp < k.jend && k.jsonBuf[k.jp] >= 0x30 && k.jsonBuf[k.jp] <= 0x39 {
			k.jp++
		}
	}
	return k.jp > start
}

func (k *viewerKernel) jsonLiteral(s string) bool {
	for i := 0; i < len(s); i++ {
		if k.jp >= k.jend || k.jsonBuf[k.jp] != s[i] {
			return false
		}
		k.jp++
	}
	return true
}

func (k *viewerKernel) jsonArray() bool {
	k.jdepth++
	if k.jdepth > 64 || k.jp >= k.jend || k.jsonBuf[k.jp] != 0x5b {
		return false
	}
	k.jp++
	k.jsonWs()
	if k.jp < k.jend && k.jsonBuf[k.jp] == 0x5d {
		k.jp++
		k.jdepth--
		return true
	}
	for {
		if !k.jsonValue() {
			return false
		}
		k.jsonWs()
		if k.jp >= k.jend {
			return false
		}
		if k.jsonBuf[k.jp] == 0x5d {
			k.jp++
			k.jdepth--
			return true
		}
		if k.jsonBuf[k.jp] != 0x2c {
			return false
		}
		k.jp++
		k.jsonWs()
	}
}

func (k *viewerKernel) jsonObject() bool {
	k.jdepth++
	if k.jdepth > 64 || k.jp >= k.jend || k.jsonBuf[k.jp] != 0x7b {
		return false
	}
	k.jp++
	k.jsonWs()
	if k.jp < k.jend && k.jsonBuf[k.jp] == 0x7d {
		k.jp++
		k.jdepth--
		return true
	}
	for {
		if !k.jsonString() {
			return false
		}
		k.jsonWs()
		if k.jp >= k.jend || k.jsonBuf[k.jp] != 0x3a {
			return false
		}
		k.jp++
		k.jsonWs()
		if !k.jsonValue() {
			return false
		}
		k.jsonWs()
		if k.jp >= k.jend {
			return false
		}
		if k.jsonBuf[k.jp] == 0x7d {
			k.jp++
			k.jdepth--
			return true
		}
		if k.jsonBuf[k.jp] != 0x2c {
			return false
		}
		k.jp++
		k.jsonWs()
	}
}

func (k *viewerKernel) jsonValue() bool {
	k.jsonWs()
	if k.jp >= k.jend {
		return false
	}
	c := k.jsonBuf[k.jp]
	if c == 0x7b {
		return k.jsonObject()
	}
	if c == 0x5b {
		return k.jsonArray()
	}
	if c == 0x22 {
		return k.jsonString()
	}
	if c == 0x74 {
		return k.jsonLiteral("true")
	}
	if c == 0x66 {
		return k.jsonLiteral("false")
	}
	if c == 0x6e {
		return k.jsonLiteral("null")
	}
	return k.jsonNumber()
}

// stageValidateGltf copies the JSON into Go memory and remembers its length.
// The harness calls it once, before timing, the way it writes the JSON into a
// linear-memory module.
func stageValidateGltf(gltfJs js.Value, length int) {
	viewerGltfLen = length
	if length < 0 {
		return
	}
	if len(viewerGltf) < length {
		viewerGltf = make([]byte, length)
	}
	if length > 0 {
		js.CopyBytesToGo(viewerGltf[:length], gltfJs)
	}
}

// validateGltfStaged and runStaged are the timed entry points: the kernel on
// the staged data. They are Wasm exports, which the page calls directly and
// in the same sequence as the exports of a linear-memory module: validate,
// then run. A function published through js.FuncOf is dispatched through
// wasm_exec.js and the Go scheduler on every call; only the entry points that
// run once go that way. The kernel does not modify its inputs, so nothing is
// restored.
//
//go:wasmexport validate_gltf_staged
func validateGltfStaged() int32 {
	return viewer.validateGltf(viewerGltf, viewerGltfLen)
}

// validateGltf is the kernel's validate_gltf, a mirror of viewer.c: the slice
// and the length are the JSON pointer and its length.
func (k *viewerKernel) validateGltf(json []byte, length int) int32 {
	if length < 0 {
		return -1
	}
	k.jsonBuf = json
	k.jp = 0
	k.jend = length
	k.jdepth = 0
	if !k.jsonValue() {
		return -2
	}
	k.jsonWs()
	if k.jp != k.jend {
		return -3
	}
	var hash uint32 = 2166136261
	for i := 0; i < length; i++ {
		hash = (hash ^ uint32(k.jsonBuf[i])) * 16777619
	}
	if length != viewerFixtureBytes || hash != viewerFixtureFnv1a {
		return -4
	}
	return 0
}

func (k *viewerKernel) outputBytes(this js.Value, args []js.Value) any {
	outJs := uint8ArrayCtor.New(viewerOutputBytes)
	js.CopyBytesToJS(outJs, k.out)
	return outJs
}

// stageRun copies the mesh, the texture and the animation table into Go
// memory, remembers the numbers and allocates the per-vertex scratch arrays.
// The harness calls it once, before timing, the way it writes the inputs into
// a linear-memory module. args is the argument list of run.
func stageRun(args []js.Value) {
	posJs := args[0]
	normJs := args[1]
	uvJs := args[2]
	indJs := args[3]
	textureJs := args[4]
	animJs := args[5]
	vertexCount := args[6].Int()
	indexCount := args[7].Int()
	decoderAllocations := uint32(args[8].Int())
	decoderApiCalls := uint32(args[9].Int())
	decoderBoundaries := uint32(args[10].Int())

	k := viewer
	if len(viewerPos) < vertexCount*3 {
		viewerPos = make([]int32, vertexCount*3)
		viewerNorm = make([]int32, vertexCount*3)
		viewerUv = make([]int32, vertexCount*2)
		k.sx = make([]int32, vertexCount)
		k.sy = make([]int32, vertexCount)
		k.sz = make([]int32, vertexCount)
		k.rny = make([]int32, vertexCount)
	}
	if len(viewerInd) < indexCount {
		viewerInd = make([]uint32, indexCount)
	}

	if vertexCount > 0 {
		js.CopyBytesToGo(unsafe.Slice((*byte)(unsafe.Pointer(&viewerPos[0])), vertexCount*3*4), asUint8Array(posJs))
		js.CopyBytesToGo(unsafe.Slice((*byte)(unsafe.Pointer(&viewerNorm[0])), vertexCount*3*4), asUint8Array(normJs))
		js.CopyBytesToGo(unsafe.Slice((*byte)(unsafe.Pointer(&viewerUv[0])), vertexCount*2*4), asUint8Array(uvJs))
	}
	if indexCount > 0 {
		js.CopyBytesToGo(unsafe.Slice((*byte)(unsafe.Pointer(&viewerInd[0])), indexCount*4), asUint8Array(indJs))
	}
	js.CopyBytesToGo(viewerTexture[:], textureJs)
	js.CopyBytesToGo(unsafe.Slice((*byte)(unsafe.Pointer(&viewerAnim[0])), len(viewerAnim)*4), asUint8Array(animJs))

	viewerVertexCount = vertexCount
	viewerIndexCount = indexCount
	viewerDecoderAllocations = decoderAllocations
	viewerDecoderApiCalls = decoderApiCalls
	viewerDecoderBoundaries = decoderBoundaries
}

//go:wasmexport run_staged
func runStaged() int32 {
	return viewer.run(
		viewerPos,
		viewerNorm,
		viewerUv,
		viewerInd,
		&viewerTexture,
		&viewerAnim,
		viewerVertexCount,
		viewerIndexCount,
		viewerDecoderAllocations,
		viewerDecoderApiCalls,
		viewerDecoderBoundaries,
	)
}

// run is the kernel's run, a mirror of viewer.c: the slices and the two array
// pointers are the input pointers. The scratch arrays and the output block
// are the kernel's own.
func (k *viewerKernel) run(
	pos []int32,
	norm []int32,
	uv []int32,
	ind []uint32,
	texture *[64 * 64 * 4]byte,
	anim *[viewerFrames * 3]int32,
	vertexCount int,
	indexCount int,
	decoderAllocations uint32,
	decoderApiCalls uint32,
	decoderBoundaries uint32,
) int32 {
	sx := k.sx
	sy := k.sy
	sz := k.sz
	rny := k.rny
	depthbuf := &k.depthbuf
	framePixels := &k.framePixels
	out := k.out
	triCount := indexCount / 3

	var visibleTotal uint32
	var pickHits uint32
	var transformHash uint32 = 2166136261
	var drawHash uint32 = 2166136261
	var rasterized uint32

	for frame := 0; frame < viewerFrames; frame++ {
		aBase := frame * 3
		co := int64(anim[aBase])
		si := int64(anim[aBase+1])
		bounce := int64(anim[aBase+2])
		var minx int32 = 2147483647
		var miny int32 = 2147483647
		var maxx int32 = -2147483648
		var maxy int32 = -2147483648

		for i := 0; i < vertexCount; i++ {
			p := i * 3
			x := -int64(pos[p])
			y := -int64(pos[p+1]) + bounce
			z := int64(pos[p+2])
			rx := (x*co - z*si) / viewerRotScale
			rz := (x*si + z*co) / viewerRotScale
			depth := 2000000 + rz
			vx := int32(48 + (rx*1000)/depth)
			vy := int32(58 - (y*1000)/depth)
			sx[i] = vx
			sy[i] = vy
			sz[i] = int32(depth)
			rny[i] = -norm[p+1]
			if vx < minx {
				minx = vx
			}
			if vy < miny {
				miny = vy
			}
			if vx > maxx {
				maxx = vx
			}
			if vy > maxy {
				maxy = vy
			}
			transformHash = viewerHashWord(transformHash, uint32(vx))
			transformHash = viewerHashWord(transformHash, uint32(vy))
			transformHash = viewerHashWord(transformHash, uint32(depth))
		}

		var visible int32
		var picked int32 = -1
		var bestDepth int32 = 2147483647
		pick := viewerIsPick(frame)
		pickx := int64(48 + (((frame/50)%3)-1)*4)
		picky := int64(70 + ((frame/50)%2)*6)

		for tri := 0; tri < triCount; tri++ {
			tBase := tri * 3
			a := ind[tBase]
			b := ind[tBase+1]
			c := ind[tBase+2]
			sxa, sya := int64(sx[a]), int64(sy[a])
			sxb, syb := int64(sx[b]), int64(sy[b])
			sxc, syc := int64(sx[c]), int64(sy[c])
			area := viewerEdge(sxa, sya, sxb, syb, sxc, syc)
			if area >= 0 {
				continue
			}
			visible++
			drawHash = viewerHashWord(drawHash, uint32(tri))
			drawHash = viewerHashWord(drawHash, uint32(frame))
			if pick {
				e0 := viewerEdge(sxa, sya, sxb, syb, pickx, picky)
				e1 := viewerEdge(sxb, syb, sxc, syc, pickx, picky)
				e2 := viewerEdge(sxc, syc, sxa, sya, pickx, picky)
				if e0 <= 0 && e1 <= 0 && e2 <= 0 {
					d := int32((int64(sz[a]) + int64(sz[b]) + int64(sz[c])) / 3)
					if d < bestDepth {
						bestDepth = d
						picked = int32(tri)
					}
				}
			}
		}

		if pick && picked >= 0 {
			pickHits++
		}
		visibleTotal += uint32(visible)

		fo := (viewerHeaderWords + frame*viewerFrameWords) * 4
		binary.LittleEndian.PutUint32(out[fo:], uint32(minx))
		binary.LittleEndian.PutUint32(out[fo+4:], uint32(miny))
		binary.LittleEndian.PutUint32(out[fo+8:], uint32(maxx))
		binary.LittleEndian.PutUint32(out[fo+12:], uint32(maxy))
		binary.LittleEndian.PutUint32(out[fo+16:], uint32(visible))
		binary.LittleEndian.PutUint32(out[fo+20:], uint32(picked))
		binary.LittleEndian.PutUint32(out[fo+24:], transformHash)
		binary.LittleEndian.PutUint32(out[fo+28:], drawHash)

		for i := range depthbuf {
			depthbuf[i] = 2147483647
		}
		clear(framePixels[:])

		for tri := 0; tri < triCount; tri++ {
			tBase := tri * 3
			a := ind[tBase]
			b := ind[tBase+1]
			c := ind[tBase+2]
			sxa32, sya32 := sx[a], sy[a]
			sxb32, syb32 := sx[b], sy[b]
			sxc32, syc32 := sx[c], sy[c]
			sxa, sya := int64(sxa32), int64(sya32)
			sxb, syb := int64(sxb32), int64(syb32)
			sxc, syc := int64(sxc32), int64(syc32)
			area := viewerEdge(sxa, sya, sxb, syb, sxc, syc)
			if area >= 0 {
				continue
			}
			lox := viewerMin3(sxa32, sxb32, sxc32)
			hix := viewerMax3(sxa32, sxb32, sxc32)
			loy := viewerMin3(sya32, syb32, syc32)
			hiy := viewerMax3(sya32, syb32, syc32)
			if lox < 0 {
				lox = 0
			}
			if hix > 95 {
				hix = 95
			}
			if loy < 0 {
				loy = 0
			}
			if hiy > 95 {
				hiy = 95
			}
			depth := int32((int64(sz[a]) + int64(sz[b]) + int64(sz[c])) / 3)
			u := int32((int64(uv[a*2]) * 63) / 65535)
			v := int32((int64(uv[a*2+1]) * 63) / 65535)
			if u < 0 {
				u = 0
			}
			if u > 63 {
				u = 63
			}
			if v < 0 {
				v = 0
			}
			if v > 63 {
				v = 63
			}
			ti := int((v*64 + u) * 4)
			light := int32(128 + (int64(rny[a])*127)/viewerNormalScale)
			if light < 64 {
				light = 64
			}
			if light > 255 {
				light = 255
			}
			tr := byte((int32(texture[ti]) * light) / 255)
			tg := byte((int32(texture[ti+1]) * light) / 255)
			tb := byte((int32(texture[ti+2]) * light) / 255)

			for y := loy; y <= hiy; y++ {
				rowBase := int(y) * viewerWidth
				y64 := int64(y)
				for x := lox; x <= hix; x++ {
					x64 := int64(x)
					e0 := viewerEdge(sxa, sya, sxb, syb, x64, y64)
					e1 := viewerEdge(sxb, syb, sxc, syc, x64, y64)
					e2 := viewerEdge(sxc, syc, sxa, sya, x64, y64)
					pi := rowBase + int(x)
					if e0 <= 0 && e1 <= 0 && e2 <= 0 && depth < depthbuf[pi] {
						depthbuf[pi] = depth
						po := pi * 4
						framePixels[po] = tr
						framePixels[po+1] = tg
						framePixels[po+2] = tb
						framePixels[po+3] = 255
						rasterized++
					}
				}
			}
		}

		dstOff := viewerPixelBaseOffset + frame*viewerFramePixelBytes
		copy(out[dstOff:dstOff+viewerFramePixelBytes], framePixels[:])
	}

	header := [viewerHeaderWords]uint32{
		0x474c5446,
		uint32(vertexCount),
		uint32(indexCount),
		viewerFrames,
		visibleTotal,
		pickHits,
		transformHash,
		drawHash,
		rasterized,
		uint32(vertexCount * viewerFrames),
		uint32(triCount * viewerFrames * 2),
		viewerFrames,
		viewerRetainedFrames,
		12,
		decoderBoundaries + 4,
		decoderAllocations + 5,
		uint32(vertexCount*8*4 + indexCount*4 + 64*64*4),
		viewerOutputBytes,
		1,
		1,
		decoderAllocations,
		decoderApiCalls,
		decoderBoundaries,
		4,
		5,
		viewerFrames,
		viewerFrames,
		0,
	}
	for i, w := range header {
		binary.LittleEndian.PutUint32(out[i*4:], w)
	}
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	// validate_gltf and run stage and run in one call, for callers that pass
	// their arrays along. Nothing times them.
	validateFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageValidateGltf(args[0], args[1].Int())
		return validateGltfStaged()
	})
	stageValidateFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageValidateGltf(args[0], args[1].Int())
		return nil
	})
	outputBytesFn := js.FuncOf(viewer.outputBytes)
	runFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageRun(args)
		return runStaged()
	})
	stageRunFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageRun(args)
		return nil
	})
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	})

	obj := js.Global().Get("Object").New()
	obj.Set("validate_gltf", validateFn)
	obj.Set("stage_validate_gltf", stageValidateFn)
	obj.Set("output_bytes", outputBytesFn)
	obj.Set("run", runFn)
	obj.Set("stage_run", stageRunFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
	validateFn.Release()
	stageValidateFn.Release()
	outputBytesFn.Release()
	runFn.Release()
	stageRunFn.Release()
	disposeFn.Release()
}
