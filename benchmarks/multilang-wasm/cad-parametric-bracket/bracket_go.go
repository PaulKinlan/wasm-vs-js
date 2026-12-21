//go:build js && wasm

// cad-parametric-bracket Go (GOOS=js GOARCH=wasm) Track A kernel — exact
// mirror of bracket_c.c / bracket.dart.
// ABI: stage_bracket(inputBytes: Uint8Array, outputBytes: Uint8Array) copies
// the input into Go memory and allocates the output buffer, before timing;
// bracket_staged() -> outputBytes is the timed Wasm export;
// read_bracket_out(outputBytes: Uint8Array) copies the last output out.
// bracket(inputBytes, outputBytes) -> outputBytes is the three in sequence.
package main

import (
	"encoding/binary"
	"math"
	"syscall/js"
)

const (
	inputBytes      = 128
	outputCapacity  = 2097152
	inputMagic      = 0x31425243
	outputMagic     = 0x314f5242
	headerBytes     = 256
	maxLoops        = 3
	maxPoints       = 40
	maxSegments     = 104
	maxTriangles    = 20000
	maxBrepVertices = 24
	maxBrepEdges    = 36
	maxBrepFaces    = 16
	maxBrepLoops    = 20
	maxBrepCoedges  = 72
	maxFaceLoops    = 3
	maxLoopCoedges  = 8

	surfacePlane    = 1
	surfaceCylinder = 2
	curveLine       = 1
	curveCircle     = 2
)

var (
	uxTable = [32]float64{
		1.0, 0.9807852804032304, 0.9238795325112867, 0.8314696123025452,
		0.7071067811865476, 0.5555702330196023, 0.38268343236508984, 0.19509032201612833,
		0.0, -0.19509032201612833, -0.38268343236508984, -0.5555702330196023,
		-0.7071067811865476, -0.8314696123025452, -0.9238795325112867, -0.9807852804032304,
		-1.0, -0.9807852804032304, -0.9238795325112867, -0.8314696123025452,
		-0.7071067811865476, -0.5555702330196023, -0.38268343236508984, -0.19509032201612833,
		0.0, 0.19509032201612833, 0.38268343236508984, 0.5555702330196023,
		0.7071067811865476, 0.8314696123025452, 0.9238795325112867, 0.9807852804032304,
	}
	uyTable = [32]float64{
		0.0, 0.19509032201612825, 0.3826834323650898, 0.5555702330196022,
		0.7071067811865475, 0.8314696123025452, 0.9238795325112867, 0.9807852804032304,
		1.0, 0.9807852804032304, 0.9238795325112867, 0.8314696123025452,
		0.7071067811865475, 0.5555702330196022, 0.3826834323650898, 0.19509032201612825,
		0.0, -0.19509032201612825, -0.3826834323650898, -0.5555702330196022,
		-0.7071067811865475, -0.8314696123025452, -0.9238795325112867, -0.9807852804032304,
		-1.0, -0.9807852804032304, -0.9238795325112867, -0.8314696123025452,
		-0.7071067811865475, -0.5555702330196022, -0.3826834323650898, -0.19509032201612825,
	}

	uint8ArrayCtor js.Value
	ws             bracketWorkspace

	// The staged input, and the buffer the kernel writes its output to.
	bracketIn  []byte
	bracketOut []byte

	// What the last run returned.
	bracketCount int
)

type p2 struct {
	x, y float64
}

type segment struct {
	a, b p2
}

type hit struct {
	edge segment
	x    float64
}

type brepVertex struct {
	x, y, z float64
}

type brepEdge struct {
	curve       int
	v0          int
	v1          int
	startIndex  int
	steps       int
	coedgeCount int
	coedges     [2]int
	cx          float64
	cy          float64
	radius      float64
}

type brepFace struct {
	surface   int
	loopCount int
	loops     [maxFaceLoops]int
	cx        float64
	cy        float64
	radius    float64
}

type brepLoop struct {
	face        int
	coedgeCount int
	coedges     [maxLoopCoedges]int
}

type brepCoedge struct {
	edge        int
	face        int
	loop        int
	next        int
	previous    int
	orientation int
}

type brepSolid struct {
	vertices       [maxBrepVertices]brepVertex
	edges          [maxBrepEdges]brepEdge
	faces          [maxBrepFaces]brepFace
	brepLoops      [maxBrepLoops]brepLoop
	coedges        [maxBrepCoedges]brepCoedge
	vertexCount    int
	edgeCount      int
	faceCount      int
	loopCount      int
	coedgeCount    int
	holeCount      int
	featureNodes   int
	boxSolids      int
	cylinderSolids int
	booleanCuts    int
	filletEdges    int
}

type brepTopology struct {
	connectedComponents int
	shells              int
	genus               int
	eulerCharacteristic int
}

type bracketWorkspace struct {
	loops        [maxLoops][maxPoints]p2
	loopLengths  [maxLoops]int
	edgeData     [maxSegments]segment
	triangleData [maxTriangles * 9]float64
	ys           [maxSegments]float64
	xs           [maxSegments]float64
	bottomCuts   [maxSegments + 2]float64
	topCuts      [maxSegments + 2]float64
	hits         [maxSegments]hit
	brep         brepSolid
	cylinderTool brepSolid
}

func asUint8Array(ta js.Value) js.Value {
	if ta.InstanceOf(uint8ArrayCtor) {
		return ta
	}
	return uint8ArrayCtor.New(ta.Get("buffer"), ta.Get("byteOffset"), ta.Get("byteLength"))
}

func readU32LE(b []byte, off int) uint32 {
	return binary.LittleEndian.Uint32(b[off : off+4])
}

func readF64LE(b []byte, off int) float64 {
	return math.Float64frombits(binary.LittleEndian.Uint64(b[off : off+8]))
}

func writeU32LE(b []byte, off int, v uint32) {
	binary.LittleEndian.PutUint32(b[off:off+4], v)
}

func writeU64LE(b []byte, off int, v uint64) {
	binary.LittleEndian.PutUint64(b[off:off+8], v)
}

func writeF64LE(b []byte, off int, v float64) {
	binary.LittleEndian.PutUint64(b[off:off+8], math.Float64bits(v))
}

func initSolid(solid *brepSolid) {
	*solid = brepSolid{}
}

func addVertex(solid *brepSolid, x, y, z float64) int {
	id := solid.vertexCount
	solid.vertexCount++
	solid.vertices[id] = brepVertex{x: x, y: y, z: z}
	return id
}

func addFace(solid *brepSolid, surface int, cx, cy, radius float64) int {
	id := solid.faceCount
	solid.faceCount++
	solid.faces[id] = brepFace{surface: surface, cx: cx, cy: cy, radius: radius}
	return id
}

func configureEdge(solid *brepSolid, id, curve, v0, v1 int, cx, cy, radius float64, start, steps int) {
	solid.edges[id] = brepEdge{
		curve:      curve,
		v0:         v0,
		v1:         v1,
		startIndex: start,
		steps:      steps,
		cx:         cx,
		cy:         cy,
		radius:     radius,
	}
}

func addEdge(solid *brepSolid, curve, v0, v1 int, cx, cy, radius float64, start, steps int) int {
	id := solid.edgeCount
	solid.edgeCount++
	configureEdge(solid, id, curve, v0, v1, cx, cy, radius, start, steps)
	return id
}

func addLoop(solid *brepSolid, face int, edgeIDs []int, orientations []int) int {
	count := len(edgeIDs)
	loopID := solid.loopCount
	solid.loopCount++
	loop := &solid.brepLoops[loopID]
	loop.face = face
	loop.coedgeCount = count
	f := &solid.faces[face]
	f.loops[f.loopCount] = loopID
	f.loopCount++
	for i := 0; i < count; i++ {
		coedgeID := solid.coedgeCount
		solid.coedgeCount++
		solid.coedges[coedgeID] = brepCoedge{
			edge:        edgeIDs[i],
			face:        face,
			loop:        loopID,
			orientation: orientations[i],
		}
		loop.coedges[i] = coedgeID
		edge := &solid.edges[edgeIDs[i]]
		edge.coedges[edge.coedgeCount] = coedgeID
		edge.coedgeCount++
	}
	for i := 0; i < count; i++ {
		coedge := &solid.coedges[loop.coedges[i]]
		coedge.previous = loop.coedges[(i+count-1)%count]
		coedge.next = loop.coedges[(i+1)%count]
	}
	return loopID
}

func resetIncidence(solid *brepSolid) {
	solid.loopCount = 0
	solid.coedgeCount = 0
	for i := 0; i < solid.edgeCount; i++ {
		solid.edges[i].coedgeCount = 0
	}
	for i := 0; i < solid.faceCount; i++ {
		solid.faces[i].loopCount = 0
	}
}

func makeBoxSolid(solid *brepSolid, w, h, depth float64) {
	initSolid(solid)
	px := [4]float64{0.0, w, w, 0.0}
	py := [4]float64{0.0, 0.0, h, h}
	for z := 0; z < 2; z++ {
		zv := 0.0
		if z != 0 {
			zv = depth
		}
		for i := 0; i < 4; i++ {
			addVertex(solid, px[i], py[i], zv)
		}
	}
	bottom := addFace(solid, surfacePlane, 0, 0, 0)
	top := addFace(solid, surfacePlane, 0, 0, 0)
	var sides [4]int
	for i := 0; i < 4; i++ {
		sides[i] = addFace(solid, surfacePlane, 0, 0, 0)
	}
	var bottomEdges, topEdges, vertical [4]int
	for i := 0; i < 4; i++ {
		bottomEdges[i] = addEdge(solid, curveLine, i, (i+1)%4, 0, 0, 0, 0, 0)
		topEdges[i] = addEdge(solid, curveLine, 4+i, 4+(i+1)%4, 0, 0, 0, 0, 0)
		vertical[i] = addEdge(solid, curveLine, i, 4+i, 0, 0, 0, 0, 0)
	}
	bottomLoop := [4]int{bottomEdges[3], bottomEdges[2], bottomEdges[1], bottomEdges[0]}
	negative := [4]int{-1, -1, -1, -1}
	positive := [4]int{1, 1, 1, 1}
	addLoop(solid, bottom, bottomLoop[:], negative[:])
	addLoop(solid, top, topEdges[:], positive[:])
	sideOrient := [4]int{1, 1, -1, -1}
	for i := 0; i < 4; i++ {
		sideLoop := [4]int{bottomEdges[i], vertical[(i+1)%4], topEdges[i], vertical[i]}
		addLoop(solid, sides[i], sideLoop[:], sideOrient[:])
	}
	solid.featureNodes++
	solid.boxSolids++
}

func makeCylinderSolid(tool *brepSolid, cx, cy, radius, depth float64) {
	initSolid(tool)
	v0 := addVertex(tool, cx+radius, cy, 0.0)
	v1 := addVertex(tool, cx+radius, cy, depth)
	bottom := addFace(tool, surfacePlane, 0, 0, 0)
	top := addFace(tool, surfacePlane, 0, 0, 0)
	wall := addFace(tool, surfaceCylinder, cx, cy, radius)
	rim0 := addEdge(tool, curveCircle, v0, v0, cx, cy, radius, 0, 32)
	rim1 := addEdge(tool, curveCircle, v1, v1, cx, cy, radius, 0, 32)
	seam := addEdge(tool, curveLine, v0, v1, 0, 0, 0, 0, 0)
	addLoop(tool, bottom, []int{rim0}, []int{-1})
	addLoop(tool, top, []int{rim1}, []int{1})
	addLoop(tool, wall, []int{rim0, seam, rim1, seam}, []int{1, 1, -1, -1})
	tool.featureNodes++
	tool.cylinderSolids++
}

func validateBrep(solid *brepSolid, topology *brepTopology) bool {
	if solid.faceCount == 0 {
		return false
	}
	for edge := 0; edge < solid.edgeCount; edge++ {
		item := &solid.edges[edge]
		if item.v0 >= solid.vertexCount || item.v1 >= solid.vertexCount || item.coedgeCount != 2 {
			return false
		}
		a := &solid.coedges[item.coedges[0]]
		b := &solid.coedges[item.coedges[1]]
		if a.edge != edge || b.edge != edge || a.orientation+b.orientation != 0 {
			return false
		}
	}
	for face := 0; face < solid.faceCount; face++ {
		item := &solid.faces[face]
		if item.loopCount == 0 {
			return false
		}
		for li := 0; li < item.loopCount; li++ {
			loopID := item.loops[li]
			if loopID >= solid.loopCount {
				return false
			}
			loop := &solid.brepLoops[loopID]
			if loop.face != face || loop.coedgeCount == 0 {
				return false
			}
			for i := 0; i < loop.coedgeCount; i++ {
				id := loop.coedges[i]
				if id >= solid.coedgeCount {
					return false
				}
				coedge := &solid.coedges[id]
				if coedge.face != face || coedge.loop != loopID ||
					coedge.previous != loop.coedges[(i+loop.coedgeCount-1)%loop.coedgeCount] ||
					coedge.next != loop.coedges[(i+1)%loop.coedgeCount] {
					return false
				}
			}
		}
	}
	var visited [maxBrepFaces]int
	components := 0
	for start := 0; start < solid.faceCount; start++ {
		if visited[start] != 0 {
			continue
		}
		var queue [maxBrepFaces]int
		head, tail := 0, 0
		queue[tail] = start
		tail++
		visited[start] = 1
		components++
		for head < tail {
			face := queue[head]
			head++
			for edge := 0; edge < solid.edgeCount; edge++ {
				item := &solid.edges[edge]
				a := solid.coedges[item.coedges[0]].face
				b := solid.coedges[item.coedges[1]].face
				next := maxBrepFaces
				if a == face {
					next = b
				} else if b == face {
					next = a
				}
				if next < solid.faceCount && visited[next] == 0 {
					visited[next] = 1
					queue[tail] = next
					tail++
				}
			}
		}
	}
	euler := solid.vertexCount - solid.edgeCount + solid.faceCount - (solid.loopCount - solid.faceCount)
	twiceGenus := 2*components - euler
	if twiceGenus < 0 || twiceGenus&1 != 0 {
		return false
	}
	topology.connectedComponents = components
	topology.shells = components
	topology.eulerCharacteristic = euler
	topology.genus = twiceGenus / 2
	return true
}

func booleanCut(solid, tool *brepSolid, w, h, fillet float64, booleanTests *int) bool {
	var toolTopo brepTopology
	if !validateBrep(tool, &toolTopo) || toolTopo.genus != 0 {
		return false
	}
	cyl := tool.faces[2]
	cx, cy, radius := cyl.cx, cyl.cy, cyl.radius
	for k := 0; k < 32; k++ {
		x := cx + radius*uxTable[k]
		y := cy + radius*uyTable[k]
		var qx, qy float64
		if x < fillet {
			qx = fillet - x
		} else if x > w-fillet {
			qx = x - (w - fillet)
		}
		if y < fillet {
			qy = fillet - y
		} else if y > h-fillet {
			qy = y - (h - fillet)
		}
		*booleanTests++
		if x < 0.0 || x > w || y < 0.0 || y > h || qx*qx+qy*qy > fillet*fillet+1e-15 {
			return false
		}
	}
	v0 := addVertex(solid, tool.vertices[0].x, tool.vertices[0].y, tool.vertices[0].z)
	v1 := addVertex(solid, tool.vertices[1].x, tool.vertices[1].y, tool.vertices[1].z)
	wall := addFace(solid, surfaceCylinder, cx, cy, radius)
	rim0 := addEdge(solid, curveCircle, v0, v0, cx, cy, radius, 0, 32)
	rim1 := addEdge(solid, curveCircle, v1, v1, cx, cy, radius, 0, 32)
	seam := addEdge(solid, curveLine, v0, v1, 0, 0, 0, 0, 0)
	addLoop(solid, 0, []int{rim0}, []int{1})
	addLoop(solid, 1, []int{rim1}, []int{-1})
	addLoop(solid, wall, []int{rim0, seam, rim1, seam}, []int{-1, 1, 1, -1})
	solid.holeCount++
	solid.featureNodes += 2
	solid.cylinderSolids++
	solid.booleanCuts++
	var topo brepTopology
	return validateBrep(solid, &topo)
}

func profilePoint(i int, w, h, r float64) p2 {
	px := [8]float64{r, w - r, w, w, w - r, r, 0.0, 0.0}
	py := [8]float64{0.0, 0.0, r, h - r, h, h, h - r, r}
	return p2{x: px[i], y: py[i]}
}

func profileCurve(i int, w, h, r float64) (cx, cy float64, start int) {
	switch i {
	case 1:
		return w - r, r, 24
	case 3:
		return w - r, h - r, 0
	case 5:
		return r, h - r, 8
	case 7:
		return r, r, 16
	default:
		return 0, 0, 0
	}
}

func filletVerticalEdges(solid *brepSolid, w, h, depth, radius float64) bool {
	if radius == 0.0 {
		return true
	}
	holes := solid.holeCount
	var bottomVertices [8]int
	topVertices := [8]int{4, 4, 4, 4, 4, 4, 4, 4}
	for i := 1; i < 8; i++ {
		p := profilePoint(i, w, h, radius)
		if i&1 == 0 {
			bottomVertices[i] = i / 2
			topVertices[i] = 4 + i/2
		} else {
			bottomVertices[i] = addVertex(solid, p.x, p.y, 0.0)
			topVertices[i] = addVertex(solid, p.x, p.y, depth)
		}
	}
	for i := 0; i < 8; i += 2 {
		p := profilePoint(i, w, h, radius)
		solid.vertices[bottomVertices[i]] = brepVertex{x: p.x, y: p.y, z: 0.0}
		solid.vertices[topVertices[i]] = brepVertex{x: p.x, y: p.y, z: depth}
	}
	var bottomEdges, topEdges, vertical, sides, curve [8]int
	for i := 0; i < 8; i++ {
		next := (i + 1) % 8
		cx, cy, start := profileCurve(i, w, h, radius)
		if i&1 != 0 {
			curve[i] = curveCircle
		} else {
			curve[i] = curveLine
		}
		if i&1 == 0 {
			bottomEdges[i] = i / 2
			topEdges[i] = 4 + i/2
			vertical[i] = 8 + i/2
			sides[i] = 2 + i/2
			steps := 0
			if curve[i] == curveCircle {
				steps = 8
			}
			configureEdge(solid, bottomEdges[i], curve[i], bottomVertices[i], bottomVertices[next], cx, cy, radius, start, steps)
			configureEdge(solid, topEdges[i], curve[i], topVertices[i], topVertices[next], cx, cy, radius, start, steps)
			configureEdge(solid, vertical[i], curveLine, bottomVertices[i], topVertices[i], 0, 0, 0, 0, 0)
			solid.faces[sides[i]].surface = surfacePlane
		} else {
			bottomEdges[i] = addEdge(solid, curve[i], bottomVertices[i], bottomVertices[next], cx, cy, radius, start, 8)
			topEdges[i] = addEdge(solid, curve[i], topVertices[i], topVertices[next], cx, cy, radius, start, 8)
			vertical[i] = addEdge(solid, curveLine, bottomVertices[i], topVertices[i], 0, 0, 0, 0, 0)
			sides[i] = addFace(solid, surfaceCylinder, cx, cy, radius)
			solid.featureNodes++
			solid.filletEdges++
		}
	}
	if solid.vertexCount != 16+2*holes || solid.edgeCount != 24+3*holes || solid.faceCount != 10+holes {
		return false
	}
	resetIncidence(solid)
	var reverseBottom [8]int
	negative := [8]int{-1, -1, -1, -1, -1, -1, -1, -1}
	positive := [8]int{1, 1, 1, 1, 1, 1, 1, 1}
	for i := 0; i < 8; i++ {
		reverseBottom[i] = bottomEdges[7-i]
	}
	addLoop(solid, 0, reverseBottom[:], negative[:])
	addLoop(solid, 1, topEdges[:], positive[:])
	sideOrient := [4]int{1, 1, -1, -1}
	for i := 0; i < 8; i++ {
		sideLoop := [4]int{bottomEdges[i], vertical[(i+1)%8], topEdges[i], vertical[i]}
		addLoop(solid, sides[i], sideLoop[:], sideOrient[:])
	}
	for hole := 0; hole < holes; hole++ {
		wall := 6 + hole
		edge := 12 + hole*3
		addLoop(solid, 0, []int{edge}, []int{1})
		addLoop(solid, 1, []int{edge + 1}, []int{-1})
		addLoop(solid, wall, []int{edge, edge + 2, edge + 1, edge + 2}, []int{-1, 1, 1, -1})
	}
	var topo brepTopology
	return validateBrep(solid, &topo)
}

func (w *bracketWorkspace) constructFaceLoopsFromBrep(solid *brepSolid, face int) int {
	plane := &solid.faces[face]
	if plane.loopCount > maxLoops {
		return 0
	}
	for li := 0; li < plane.loopCount; li++ {
		loop := &solid.brepLoops[plane.loops[li]]
		cursor := 0
		for ci := 0; ci < loop.coedgeCount; ci++ {
			coedge := &solid.coedges[loop.coedges[ci]]
			edge := &solid.edges[coedge.edge]
			if edge.curve == curveLine {
				vertex := edge.v1
				if coedge.orientation > 0 {
					vertex = edge.v0
				}
				w.loops[li][cursor] = p2{x: solid.vertices[vertex].x, y: solid.vertices[vertex].y}
				cursor++
			} else if coedge.orientation > 0 {
				for step := 0; step < edge.steps; step++ {
					q := (edge.startIndex + step) & 31
					w.loops[li][cursor] = p2{
						x: edge.cx + edge.radius*uxTable[q],
						y: edge.cy + edge.radius*uyTable[q],
					}
					cursor++
				}
			} else {
				for step := edge.steps; step > 0; step-- {
					q := (edge.startIndex + step) & 31
					w.loops[li][cursor] = p2{
						x: edge.cx + edge.radius*uxTable[q],
						y: edge.cy + edge.radius*uyTable[q],
					}
					cursor++
				}
			}
		}
		w.loopLengths[li] = cursor
	}
	return plane.loopCount
}

func xAt(s segment, y float64) float64 {
	if s.a.y == s.b.y {
		if s.a.x < s.b.x {
			return s.a.x
		}
		return s.b.x
	}
	return s.a.x + (s.b.x-s.a.x)*((y-s.a.y)/(s.b.y-s.a.y))
}

func (w *bracketWorkspace) addTriangle(triCount *int, ax, ay, az, bx, by, bz, cx, cy, cz float64) {
	abx, aby, abz := bx-ax, by-ay, bz-az
	acx, acy, acz := cx-ax, cy-ay, cz-az
	nx := aby*acz - abz*acy
	ny := abz*acx - abx*acz
	nz := abx*acy - aby*acx
	count := *triCount
	if nx*nx+ny*ny+nz*nz <= 1e-30 || count >= maxTriangles {
		return
	}
	o := count * 9
	w.triangleData[o] = ax
	w.triangleData[o+1] = ay
	w.triangleData[o+2] = az
	w.triangleData[o+3] = bx
	w.triangleData[o+4] = by
	w.triangleData[o+5] = bz
	w.triangleData[o+6] = cx
	w.triangleData[o+7] = cy
	w.triangleData[o+8] = cz
	*triCount = count + 1
}

func (w *bracketWorkspace) tessellateFaces(loopCount int, depth float64, bands, tests, comparisons *int) int {
	edgeCount, yCount, xCount := 0, 0, 0
	for l := 0; l < loopCount; l++ {
		ll := w.loopLengths[l]
		for i := 0; i < ll; i++ {
			w.edgeData[edgeCount] = segment{a: w.loops[l][i], b: w.loops[l][(i+1)%ll]}
			edgeCount++
			w.ys[yCount] = w.loops[l][i].y
			yCount++
			w.xs[xCount] = w.loops[l][i].x
			xCount++
		}
	}
	for i := 1; i < yCount; i++ {
		value := w.ys[i]
		j := i
		for j > 0 && w.ys[j-1] > value {
			w.ys[j] = w.ys[j-1]
			j--
		}
		w.ys[j] = value
	}
	uniqueY := 0
	for i := 0; i < yCount; i++ {
		if i == 0 || w.ys[i] != w.ys[i-1] {
			w.ys[uniqueY] = w.ys[i]
			uniqueY++
		}
	}
	for i := 1; i < xCount; i++ {
		value := w.xs[i]
		j := i
		for j > 0 && w.xs[j-1] > value {
			w.xs[j] = w.xs[j-1]
			j--
		}
		w.xs[j] = value
	}
	uniqueX := 0
	for i := 0; i < xCount; i++ {
		if i == 0 || w.xs[i] != w.xs[i-1] {
			w.xs[uniqueX] = w.xs[i]
			uniqueX++
		}
	}

	triCount := 0
	for band := 0; band+1 < uniqueY; band++ {
		y0, y1 := w.ys[band], w.ys[band+1]
		if !(y1 > y0) {
			continue
		}
		mid := (y0 + y1) * 0.5
		hitCount := 0
		for e := 0; e < edgeCount; e++ {
			*tests++
			s := w.edgeData[e]
			ay, by := s.a.y, s.b.y
			if (ay <= mid && mid < by) || (by <= mid && mid < ay) {
				value := xAt(s, mid)
				j := hitCount
				hitCount++
				w.hits[j] = hit{edge: s, x: value}
				for j > 0 {
					*comparisons++
					if w.hits[j-1].x <= value {
						break
					}
					w.hits[j] = w.hits[j-1]
					j--
				}
				w.hits[j] = hit{edge: s, x: value}
			}
		}
		if hitCount&1 != 0 {
			return 0
		}
		*bands++
		for i := 0; i < hitCount; i += 2 {
			l, r := w.hits[i].edge, w.hits[i+1].edge
			l0, l1, r0, r1 := xAt(l, y0), xAt(l, y1), xAt(r, y0), xAt(r, y1)
			bottomCount, topCount := 0, 0
			w.bottomCuts[bottomCount] = l0
			bottomCount++
			for q := 0; q < uniqueX; q++ {
				if w.xs[q] > l0 && w.xs[q] < r0 {
					w.bottomCuts[bottomCount] = w.xs[q]
					bottomCount++
				}
			}
			if r0 != l0 {
				w.bottomCuts[bottomCount] = r0
				bottomCount++
			}
			w.topCuts[topCount] = l1
			topCount++
			for q := 0; q < uniqueX; q++ {
				if w.xs[q] > l1 && w.xs[q] < r1 {
					w.topCuts[topCount] = w.xs[q]
					topCount++
				}
			}
			if r1 != l1 {
				w.topCuts[topCount] = r1
				topCount++
			}
			bi, ti := 0, 0
			for bi+1 < bottomCount || ti+1 < topCount {
				bp := math.MaxFloat64
				if bi+1 < bottomCount {
					bp = (w.bottomCuts[bi+1] - l0) / (r0 - l0)
				}
				tp := math.MaxFloat64
				if ti+1 < topCount {
					tp = (w.topCuts[ti+1] - l1) / (r1 - l1)
				}
				if bp <= tp {
					w.addTriangle(&triCount, w.bottomCuts[bi], y0, depth, w.bottomCuts[bi+1], y0, depth, w.topCuts[ti], y1, depth)
					w.addTriangle(&triCount, w.bottomCuts[bi], y0, 0.0, w.topCuts[ti], y1, 0.0, w.bottomCuts[bi+1], y0, 0.0)
					bi++
				} else {
					w.addTriangle(&triCount, w.bottomCuts[bi], y0, depth, w.topCuts[ti+1], y1, depth, w.topCuts[ti], y1, depth)
					w.addTriangle(&triCount, w.bottomCuts[bi], y0, 0.0, w.topCuts[ti], y1, 0.0, w.topCuts[ti+1], y1, 0.0)
					ti++
				}
			}
		}
	}

	for l := 0; l < loopCount; l++ {
		ll := w.loopLengths[l]
		for i := 0; i < ll; i++ {
			side := segment{a: w.loops[l][i], b: w.loops[l][(i+1)%ll]}
			a, b := side.a, side.b
			if a.y == b.y {
				have := false
				prior := 0.0
				if a.x < b.x {
					for q := 0; q < uniqueX; q++ {
						if w.xs[q] >= a.x && w.xs[q] <= b.x {
							if have {
								w.addTriangle(&triCount, prior, a.y, 0.0, w.xs[q], a.y, 0.0, w.xs[q], a.y, depth)
								w.addTriangle(&triCount, prior, a.y, 0.0, w.xs[q], a.y, depth, prior, a.y, depth)
							}
							prior = w.xs[q]
							have = true
						}
					}
				} else {
					for q := uniqueX; q > 0; q-- {
						qi := q - 1
						if w.xs[qi] <= a.x && w.xs[qi] >= b.x {
							if have {
								w.addTriangle(&triCount, prior, a.y, 0.0, w.xs[qi], a.y, 0.0, w.xs[qi], a.y, depth)
								w.addTriangle(&triCount, prior, a.y, 0.0, w.xs[qi], a.y, depth, prior, a.y, depth)
							}
							prior = w.xs[qi]
							have = true
						}
					}
				}
			} else if a.y < b.y {
				have := false
				prior := 0.0
				for q := 0; q < uniqueY; q++ {
					if w.ys[q] >= a.y && w.ys[q] <= b.y {
						if have {
							y0, y1 := prior, w.ys[q]
							x0, x1 := xAt(side, y0), xAt(side, y1)
							w.addTriangle(&triCount, x0, y0, 0.0, x1, y1, 0.0, x1, y1, depth)
							w.addTriangle(&triCount, x0, y0, 0.0, x1, y1, depth, x0, y0, depth)
						}
						prior = w.ys[q]
						have = true
					}
				}
			} else {
				have := false
				prior := 0.0
				for q := uniqueY; q > 0; q-- {
					qi := q - 1
					if w.ys[qi] <= a.y && w.ys[qi] >= b.y {
						if have {
							y0, y1 := prior, w.ys[qi]
							x0, x1 := xAt(side, y0), xAt(side, y1)
							w.addTriangle(&triCount, x0, y0, 0.0, x1, y1, 0.0, x1, y1, depth)
							w.addTriangle(&triCount, x0, y0, 0.0, x1, y1, depth, x0, y0, depth)
						}
						prior = w.ys[qi]
						have = true
					}
				}
			}
		}
	}
	return triCount
}

// stageBracket copies the input into Go memory and allocates the output
// buffer. The harness calls it once, before timing, the way it writes the
// input into a linear-memory module, whose output region is part of its
// memory. Of the output argument only the length is used.
func stageBracket(inputJs, outputJs js.Value) {
	bracketIn = make([]byte, inputJs.Length())
	js.CopyBytesToGo(bracketIn, asUint8Array(inputJs))
	bracketOut = make([]byte, outputJs.Length())
	bracketCount = 0
}

// bracketStaged is the timed entry point: the kernel on the staged data. It
// is a Wasm export, which the page calls directly, like a C export. A
// function published through js.FuncOf is dispatched through wasm_exec.js and
// the Go scheduler on every call; only the entry points that run once go
// that way. The kernel does not modify its input, so nothing is restored.
//
//go:wasmexport bracket_staged
func bracketStaged() uint32 {
	bracketCount = ws.run(bracketIn, bracketOut)
	return uint32(bracketCount)
}

// readBracketOut copies the output bytes of the last run to the caller, for
// the output check.
func readBracketOut(outputJs js.Value) {
	js.CopyBytesToJS(asUint8Array(outputJs), bracketOut[:bracketCount])
}

// run is the kernel, a mirror of run() in bracket_c.c. It reads the input
// bytes from in, writes the output bytes to out and returns their count.
func (w *bracketWorkspace) run(in, out []byte) int {
	if len(in) < inputBytes {
		return 0
	}
	in = in[:inputBytes]

	if readU32LE(in, 0) != inputMagic || readU32LE(in, 4) != 1 || readU32LE(in, 8) > 2 ||
		readU32LE(in, 12) != 8 || readU32LE(in, 16) != 32 {
		return 0
	}
	holeCount := int(readU32LE(in, 8))
	width := readF64LE(in, 24)
	height := readF64LE(in, 32)
	depth := readF64LE(in, 40)
	fillet := readF64LE(in, 48)
	holeR := readF64LE(in, 56)
	minWH := width
	if height < minWH {
		minWH = height
	}
	if width != width || height != height || depth != depth || fillet != fillet || holeR != holeR ||
		!(width > 0.0 && height > 0.0 && depth > 0.0 && fillet >= 0.0 && holeR > 0.0 && fillet*2.0 < minWH) {
		return 0
	}
	for hole := 0; hole < holeCount; hole++ {
		cx := readF64LE(in, 64+hole*16)
		cy := readF64LE(in, 72+hole*16)
		if cx != cx || cy != cy {
			return 0
		}
	}
	for a := 0; a < holeCount; a++ {
		for b := a + 1; b < holeCount; b++ {
			dx := readF64LE(in, 64+a*16) - readF64LE(in, 64+b*16)
			dy := readF64LE(in, 72+a*16) - readF64LE(in, 72+b*16)
			if dx*dx+dy*dy <= 4.0*holeR*holeR {
				return 0
			}
		}
	}

	makeBoxSolid(&w.brep, width, height, depth)
	booleanTests := 0
	for hole := 0; hole < holeCount; hole++ {
		cx := readF64LE(in, 64+hole*16)
		cy := readF64LE(in, 72+hole*16)
		makeCylinderSolid(&w.cylinderTool, cx, cy, holeR, depth)
		if !booleanCut(&w.brep, &w.cylinderTool, width, height, fillet, &booleanTests) {
			return 0
		}
	}
	if !filletVerticalEdges(&w.brep, width, height, depth, fillet) {
		return 0
	}
	w.brep.featureNodes++
	var topo brepTopology
	if !validateBrep(&w.brep, &topo) || topo.genus != holeCount {
		return 0
	}
	loopCount := w.constructFaceLoopsFromBrep(&w.brep, 1)
	if loopCount == 0 {
		return 0
	}
	var bands, tests, comparisons int
	triangleCount := w.tessellateFaces(loopCount, depth, &bands, &tests, &comparisons)
	if triangleCount == 0 {
		return 0
	}
	loopValues := 0
	for l := 0; l < loopCount; l++ {
		loopValues += w.loopLengths[l] * 2
	}
	outputBytes := headerBytes + loopValues*8 + triangleCount*72
	if outputBytes > outputCapacity || outputBytes > len(out) {
		return 0
	}

	out = out[:outputBytes]
	clear(out[:headerBytes])

	writeU32LE(out, 0, outputMagic)
	writeU32LE(out, 4, 2)
	writeU32LE(out, 8, uint32(w.loopLengths[0]))
	writeU32LE(out, 12, uint32(holeCount))
	writeU32LE(out, 16, 32)
	writeU32LE(out, 20, uint32(triangleCount))
	writeU32LE(out, 24, uint32(w.brep.faceCount))
	writeU32LE(out, 28, uint32(w.brep.edgeCount))
	writeU32LE(out, 32, uint32(w.brep.vertexCount))
	writeU32LE(out, 36, uint32(topo.genus))
	writeU32LE(out, 40, uint32(w.brep.coedgeCount))
	writeU32LE(out, 44, uint32(w.brep.loopCount))
	writeU32LE(out, 48, uint32(int32(topo.eulerCharacteristic)))
	writeU32LE(out, 52, uint32(topo.connectedComponents))
	writeU32LE(out, 56, uint32(topo.shells))
	writeU32LE(out, 60, 0)

	counters := [13]uint64{
		uint64(w.brep.featureNodes),
		uint64(w.brep.boxSolids),
		uint64(w.brep.cylinderSolids),
		uint64(w.brep.booleanCuts),
		uint64(w.brep.filletEdges),
		uint64(booleanTests),
		uint64(bands),
		uint64(tests),
		uint64(comparisons),
		uint64(triangleCount),
		uint64(triangleCount * 3),
		uint64(inputBytes),
		uint64(outputBytes),
	}
	for i := 0; i < 13; i++ {
		writeU64LE(out, 64+i*8, counters[i])
	}

	off := headerBytes
	for l := 0; l < loopCount; l++ {
		for i := 0; i < w.loopLengths[l]; i++ {
			writeF64LE(out, off, w.loops[l][i].x)
			off += 8
			writeF64LE(out, off, w.loops[l][i].y)
			off += 8
		}
	}
	for i := 0; i < triangleCount*9; i++ {
		writeF64LE(out, off, w.triangleData[i])
		off += 8
	}

	return outputBytes
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	closed := false

	// bracket stages, runs and reads back in one call, for callers that pass
	// their arrays along. Nothing times it.
	bracketFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageBracket(args[0], args[1])
		count := bracketStaged()
		readBracketOut(args[1])
		return count
	})
	stageBracketFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		stageBracket(args[0], args[1])
		return nil
	})
	readBracketOutFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		readBracketOut(args[0])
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
	obj.Set("bracket", bracketFn)
	obj.Set("stage_bracket", stageBracketFn)
	obj.Set("read_bracket_out", readBracketOutFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)

	<-done
	bracketFn.Release()
	stageBracketFn.Release()
	readBracketOutFn.Release()
	disposeFn.Release()
}
