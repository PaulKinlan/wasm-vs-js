//go:build js && wasm

// cad-mesh-repair Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror of
// mesh_repair.c / mesh_repair.dart / engine.js repairMeshJavaScript.
// ABI: stage_meshRepair(inputJs: Uint8Array, outJs: Int32Array) copies the
// STL into Go memory once, before timing, as the linear-memory variants run on
// a copy in their memory; meshRepair_staged() -> word count is the timed
// kernel; read_meshRepair_out(outJs) copies the last result out.
// meshRepair(inputJs, outJs) -> word count is the three in sequence.
package main

import (
	"encoding/binary"
	"math"
	"syscall/js"
	"unsafe"
)

const (
	maxF        = 4096
	maxV        = 4096
	headerWords = 20
)

type vec3 struct {
	x, y, z int32
}

type face3 struct {
	v [3]int32
}

var uint8ArrayCtor js.Value

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func i32AsBytes(s []int32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
}

func readF32LE(b []byte, at int) float32 {
	return math.Float32frombits(binary.LittleEndian.Uint32(b[at : at+4]))
}

func quantize(x float32) int32 {
	if x != x || x > 100000.0 || x < -100000.0 {
		return 0x7fffffff
	}
	product := x * float32(10000.0)
	var adjusted float32
	if product < 0 {
		adjusted = product - float32(0.5)
	} else {
		adjusted = product + float32(0.5)
	}
	return int32(adjusted)
}

func sameEdge(a, b, c, d int32) bool {
	return (a == c && b == d) || (a == d && b == c)
}

var (
	// The staged input, and the array the kernel writes.
	meshInput []byte
	meshOut   []int32

	// What the last run returned.
	meshWords int
)

// stageMeshRepair copies the STL into Go memory and allocates the output
// array. The harness calls it once, before timing, the way it writes the STL
// into a linear-memory module, whose output region is laid out in its memory.
// Of the output argument only the length is used.
func stageMeshRepair(inputJs, outJs js.Value) {
	meshInput = make([]byte, inputJs.Length())
	js.CopyBytesToGo(meshInput, asUint8Array(inputJs))
	meshOut = make([]int32, outJs.Length())
}

// meshRepairStaged is the timed entry point: the kernel on the staged data.
// It is a Wasm export, which the page calls directly, like a C export. A
// function published through js.FuncOf is dispatched through wasm_exec.js and
// the Go scheduler on every call; only the entry points that run once go
// that way. The kernel does not modify its input, so nothing is restored.
//
//go:wasmexport meshRepair_staged
func meshRepairStaged() int32 {
	meshWords = meshRepair(meshInput, meshOut)
	return int32(meshWords)
}

// readMeshRepairOut copies the words of the last run to the caller, for the
// output check.
func readMeshRepairOut(outJs js.Value) {
	words := meshWords
	if words > 0 {
		js.CopyBytesToJS(asUint8Array(outJs), i32AsBytes(meshOut[:words]))
	}
}

// meshRepair is the kernel, a mirror of mesh_repair.c.
func meshRepair(input []byte, out []int32) int {
	inLen := len(input)
	if inLen < 84 {
		return -1
	}

	n := int(binary.LittleEndian.Uint32(input[80:84]))
	if n < 1 || n > maxF || inLen != 84+n*50 {
		return -2
	}

	verts := make([]vec3, 0, maxV)
	faces := make([]face3, 0, maxF)

	var removed, flipped int32
	var vertexWeldComparisons, simplificationWeldComparisons int32
	var cleanEdgeComparisons, simplifiedEdgeComparisons, uniqueEdges int32

	findOrAddVertex := func(x, y, z int32) int32 {
		for i, v := range verts {
			vertexWeldComparisons++
			if v.x == x && v.y == y && v.z == z {
				return int32(i)
			}
		}
		if len(verts) >= maxV {
			return -1
		}
		idx := int32(len(verts))
		verts = append(verts, vec3{x: x, y: y, z: z})
		return idx
	}

	var id [3]int32
	for f := 0; f < n; f++ {
		at := 84 + f*50 + 12
		for p := 0; p < 3; p++ {
			x := quantize(readF32LE(input, at+p*12))
			y := quantize(readF32LE(input, at+p*12+4))
			z := quantize(readF32LE(input, at+p*12+8))
			if x == 0x7fffffff || y == 0x7fffffff || z == 0x7fffffff {
				return -3
			}
			vid := findOrAddVertex(x, y, z)
			if vid < 0 {
				return -3
			}
			id[p] = vid
		}
		if id[0] == id[1] || id[1] == id[2] || id[0] == id[2] {
			removed++
			continue
		}
		va := verts[id[0]]
		vb := verts[id[1]]
		vc := verts[id[2]]
		nz := int64(vb.x-va.x)*int64(vc.y-va.y) - int64(vb.y-va.y)*int64(vc.x-va.x)
		if nz == 0 {
			removed++
			continue
		}
		if nz < 0 {
			id[1], id[2] = id[2], id[1]
			flipped++
		}
		if len(faces) >= maxF {
			return -4
		}
		faces = append(faces, face3{v: id})
	}

	cleanFaceCount := len(faces)
	if cleanFaceCount%2 != 0 {
		return -5
	}

	for i := 0; i < cleanFaceCount; i++ {
		fi := faces[i].v
		for e := 0; e < 3; e++ {
			a := fi[e]
			b := fi[(e+1)%3]
			incidence := 0
			for j := 0; j < cleanFaceCount; j++ {
				fj := faces[j].v
				for q := 0; q < 3; q++ {
					cleanEdgeComparisons++
					if sameEdge(a, b, fj[q], fj[(q+1)%3]) {
						incidence++
					}
				}
			}
			if incidence > 2 {
				return -6
			}
		}
	}

	simpVerts := make([]vec3, 0, len(verts))
	remap := make([]int32, len(verts))
	for i, v := range verts {
		ox := v.x
		unit := ox / 10000
		x := ox
		if unit&1 != 0 {
			x = ox - 10000
		}
		next := int32(-1)
		for c, sv := range simpVerts {
			simplificationWeldComparisons++
			if sv.x == x && sv.y == v.y && sv.z == v.z {
				next = int32(c)
				break
			}
		}
		if next < 0 {
			next = int32(len(simpVerts))
			simpVerts = append(simpVerts, vec3{x: x, y: v.y, z: v.z})
		}
		remap[i] = next
	}

	target := cleanFaceCount / 2
	selected := make([]face3, 0, target)
	for i := 0; i < cleanFaceCount; i++ {
		fi := faces[i].v
		a, b, c := remap[fi[0]], remap[fi[1]], remap[fi[2]]
		if a != b && b != c && a != c {
			selected = append(selected, face3{v: [3]int32{a, b, c}})
		}
	}
	sc := len(selected)
	if sc != target {
		return -7
	}

	for i := 0; i < sc; i++ {
		si := selected[i].v
		for e := 0; e < 3; e++ {
			a := si[e]
			b := si[(e+1)%3]
			incidence := 0
			seen := false
			for j := 0; j < sc; j++ {
				sj := selected[j].v
				for q := 0; q < 3; q++ {
					simplifiedEdgeComparisons++
					if sameEdge(a, b, sj[q], sj[(q+1)%3]) {
						incidence++
						if j < i || (j == i && q < e) {
							seen = true
						}
					}
				}
			}
			if incidence > 2 {
				return -8
			}
			if !seen {
				uniqueEdges++
			}
		}
	}

	var volume6 int64
	for i := 0; i < sc; i++ {
		si := selected[i].v
		va := simpVerts[si[0]]
		vb := simpVerts[si[1]]
		vc := simpVerts[si[2]]
		ax, ay, az := int64(va.x), int64(va.y), int64(va.z)
		bx, by, bz := int64(vb.x), int64(vb.y), int64(vb.z)
		cx, cy, cz := int64(vc.x), int64(vc.y), int64(vc.z)
		volume6 += ax*(by*cz-bz*cy) - ay*(bx*cz-bz*cx) + az*(bx*cy-by*cx)
	}
	if volume6 != 0 {
		return -9
	}

	svCount := len(simpVerts)
	totalWords := headerWords + svCount*3 + sc*3
	outWords := out[:totalWords]
	copy(outWords, []int32{
		0x4d455348,
		2,
		int32(n),
		int32(len(verts)),
		int32(cleanFaceCount),
		int32(target),
		removed,
		flipped,
		int32(n * 3),
		uniqueEdges,
		int32(sc),
		int32(svCount),
		int32(volume6),
		int32(sc),
		vertexWeldComparisons,
		simplificationWeldComparisons,
		cleanEdgeComparisons,
		simplifiedEdgeComparisons,
		0,
		headerWords,
	})
	off := headerWords
	for _, v := range simpVerts {
		outWords[off] = v.x
		outWords[off+1] = v.y
		outWords[off+2] = v.z
		off += 3
	}
	for _, f := range selected {
		outWords[off] = f.v[0]
		outWords[off+1] = f.v[1]
		outWords[off+2] = f.v[2]
		off += 3
	}

	return off
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	// meshRepair stages, runs and reads back in one call, for callers that
	// pass their arrays along. Nothing times it.
	meshRepairFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageMeshRepair(args[0], args[1])
		words := meshRepairStaged()
		readMeshRepairOut(args[1])
		return words
	})
	stageMeshRepairFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageMeshRepair(args[0], args[1])
		return nil
	})
	readMeshRepairOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readMeshRepairOut(args[0])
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
	obj.Set("meshRepair", meshRepairFn)
	obj.Set("stage_meshRepair", stageMeshRepairFn)
	obj.Set("read_meshRepair_out", readMeshRepairOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	meshRepairFn.Release()
	stageMeshRepairFn.Release()
	readMeshRepairOutFn.Release()
	disposeFn.Release()
}
