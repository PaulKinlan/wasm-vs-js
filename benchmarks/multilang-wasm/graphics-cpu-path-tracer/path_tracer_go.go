//go:build js && wasm

// path_tracer_go.go — Go / Wasm (Track A) mirror of the frozen
// graphics-cpu-path-tracer engine (path_tracer.dart and path_tracer.c),
// bit-identical framebuffer + 9 counters to the JS/C oracle using strict f32
// arithmetic. ABI: render(width, height, spp, framebufferOut, countersOut).

package main

import (
	"math"
	"syscall/js"
	"unsafe"
)

const (
	ptMaxWidth   = 512
	ptMaxHeight  = 512
	ptMaxSPP     = 64
	ptMaxBounces = 4
	ptEpsilon    = float32(0.001)
)

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

type vec3 struct {
	x, y, z float32
}

type sphere struct {
	cx, cy, cz, r, cr, cg, cb, emit float32
}

type bvhNode struct {
	left, right, primitive     int
	minx, miny, minz           float32
	maxx, maxy, maxz           float32
}

var ptSpheres = [7]sphere{
	{0.0, -1001.0, 0.0, 1000.0, 0.72, 0.72, 0.72, 0.0},
	{-1001.0, 0.0, 0.0, 1000.0, 0.72, 0.12, 0.12, 0.0},
	{1001.0, 0.0, 0.0, 1000.0, 0.12, 0.72, 0.18, 0.0},
	{0.0, 0.0, -1001.0, 1000.0, 0.72, 0.72, 0.72, 0.0},
	{-0.6, -0.45, 0.3, 0.55, 0.75, 0.68, 0.22, 0.0},
	{0.65, -0.55, -0.2, 0.45, 0.2, 0.38, 0.82, 0.0},
	{0.0, 2.3, 0.0, 0.5, 1.0, 1.0, 1.0, 8.0},
}

var ptNodes = [13]bvhNode{
	{1, 2, -1, -2001, -2001, -2001, 2001, 1000, 1000},
	{3, 4, -1, -2001, -2001, -2001, 2001, 1000, 1000},
	{5, 6, -1, -0x1.266668p+0, -1, -0x1.4cccccp-1, 0x1.199998p+0, 0x1.666666p+1, 0x1.b33334p-1},
	{7, 8, -1, -1000, -2001, -2001, 1000, 1000, 1000},
	{9, 10, -1, -2001, -1000, -1000, 2001, 1000, 1000},
	{-1, -1, 4, -0x1.266668p+0, -1, -0.25, -0x1.9999ap-5, 0x1.9999ap-4, 0x1.b33334p-1},
	{11, 12, -1, -0.5, -1, -0x1.4cccccp-1, 0x1.199998p+0, 0x1.666666p+1, 0.5},
	{-1, -1, 0, -1000, -2001, -1000, 1000, -1, 1000},
	{-1, -1, 3, -1000, -1000, -2001, 1000, 1000, -1},
	{-1, -1, 1, -2001, -1000, -1000, -1, 1000, 1000},
	{-1, -1, 2, 1, -1000, -1000, 2001, 1000, 1000},
	{-1, -1, 5, 0x1.999998p-3, -1, -0x1.4cccccp-1, 0x1.199998p+0, -0x1.9999ap-4, 0x1.fffffep-3},
	{-1, -1, 6, -0.5, 0x1.ccccccp+0, -0.5, 0.5, 0x1.666666p+1, 0.5},
}

func fsqrt(x float32) float32 {
	return float32(math.Sqrt(float64(x)))
}

func minf(a, b float32) float32 {
	if a < b {
		return a
	}
	return b
}

func maxf(a, b float32) float32 {
	if a > b {
		return a
	}
	return b
}

func vadd(a, b vec3) vec3 {
	return vec3{a.x + b.x, a.y + b.y, a.z + b.z}
}

func vmul(a vec3, s float32) vec3 {
	return vec3{a.x * s, a.y * s, a.z * s}
}

func vdot(a, b vec3) float32 {
	return a.x*b.x + (a.y*b.y + a.z*b.z)
}

func vnorm(a vec3) vec3 {
	d := vdot(a, a)
	if d == 0.0 {
		return vec3{0.0, 1.0, 0.0}
	}
	l := fsqrt(d)
	return vec3{a.x / l, a.y / l, a.z / l}
}

func ptRng(x uint32) uint32 {
	x ^= x << 13
	x ^= x >> 17
	x ^= x << 5
	return x
}

func ptUnit(x uint32) float32 {
	return float32(x>>8) * (float32(1.0) / float32(16777216.0))
}

func hitBox(o, d vec3, n *bvhNode, tmax float32) bool {
	lo := ptEpsilon
	hi := tmax
	oo := [3]float32{o.x, o.y, o.z}
	dd := [3]float32{d.x, d.y, d.z}
	mn := [3]float32{n.minx, n.miny, n.minz}
	mx := [3]float32{n.maxx, n.maxy, n.maxz}
	for a := 0; a < 3; a++ {
		inv := float32(1.0) / dd[a]
		nearDelta := mn[a] - oo[a]
		farDelta := mx[a] - oo[a]
		t0 := nearDelta * inv
		t1 := farDelta * inv
		if inv < 0.0 {
			t0, t1 = t1, t0
		}
		lo = maxf(lo, t0)
		hi = minf(hi, t1)
		if hi < lo {
			return false
		}
	}
	return true
}

func intersect(o, d vec3, ct *[9]int32) (int, vec3, vec3) {
	var stack [32]int
	sp := 0
	bestIndex := -1
	best := float32(1.0e30)
	stack[sp] = 0
	sp++
	for sp > 0 {
		sp--
		ni := stack[sp]
		ct[2]++
		n := &ptNodes[ni]
		if !hitBox(o, d, n, best) {
			continue
		}
		if n.primitive >= 0 {
			ct[3]++
			s := &ptSpheres[n.primitive]
			oc := vec3{o.x - s.cx, o.y - s.cy, o.z - s.cz}
			half := vdot(oc, d)
			radiusSquared := s.r * s.r
			originSquared := vdot(oc, oc)
			c := originSquared - radiusSquared
			halfSquared := half * half
			disc := halfSquared - c
			if disc < 0.0 {
				continue
			}
			root := fsqrt(disc)
			t := -half - root
			if t <= ptEpsilon {
				t = -half + root
			}
			if t > ptEpsilon && (t < best || (t == best && n.primitive < bestIndex)) {
				best = t
				bestIndex = n.primitive
			}
		} else {
			stack[sp] = n.right
			sp++
			stack[sp] = n.left
			sp++
		}
	}
	if bestIndex < 0 {
		return -1, vec3{}, vec3{}
	}
	p := vadd(o, vmul(d, best))
	s := &ptSpheres[bestIndex]
	n := vnorm(vec3{p.x - s.cx, p.y - s.cy, p.z - s.cz})
	return bestIndex, p, n
}

func tone(value float32) uint8 {
	denominator := float32(1.0) + value
	mapped := value / denominator
	clamped := maxf(0.0, minf(1.0, mapped))
	gamma := fsqrt(clamped)
	scaled := gamma * float32(255.0)
	rounded := scaled + float32(0.5)
	q := int(rounded)
	if q < 0 {
		q = 0
	}
	if q > 255 {
		q = 255
	}
	return uint8(q)
}

type pathTracerKernel struct {
	fb []byte
}

func (k *pathTracerKernel) render(this js.Value, args []js.Value) any {
	width := args[0].Int()
	height := args[1].Int()
	spp := args[2].Int()
	framebufferJs := args[3]
	countersJs := args[4]

	if width < 1 || height < 1 || spp < 1 || width > ptMaxWidth || height > ptMaxHeight || spp > ptMaxSPP {
		return 1
	}

	fbLen := width * height * 4
	if fbLen > len(k.fb) {
		k.fb = make([]byte, fbLen)
	}
	fb := k.fb[:fbLen]

	var ct [9]int32
	ct[4] = int32(width * height * spp)
	ct[6] = 0
	ct[8] = 1

	fWidth := float32(width)
	fHeight := float32(height)
	fSPP := float32(spp)

	for y := 0; y < height; y++ {
		fy := float32(y)
		for x := 0; x < width; x++ {
			fx := float32(x)
			pixel := uint32(y*width + x)
			var ar, ag, ab float32
			for sample := 0; sample < spp; sample++ {
				state := uint32(0x6d2b79f5) ^ (pixel * 0x9e3779b9) ^ (uint32(sample) * 0x85ebca6b)
				state = ptRng(state)
				jx := ptUnit(state)
				state = ptRng(state)
				jy := ptUnit(state)
				ct[5] += 2
				pixelX := (fx + jx) / fWidth
				pixelY := (fy + jy) / fHeight
				sxCentered := pixelX*float32(2.0) - float32(1.0)
				syCentered := float32(1.0) - pixelY*float32(2.0)
				sx := sxCentered * float32(1.7)
				sy := syCentered * float32(1.7)
				origin := vec3{0.0, 0.0, 4.5}
				direction := vnorm(vec3{sx, sy, -4.5})
				throughput := vec3{1.0, 1.0, 1.0}
				radiance := vec3{0.0, 0.0, 0.0}
				ct[0]++
				for bounce := 0; bounce < ptMaxBounces; bounce++ {
					hitIndex, hitP, hitN := intersect(origin, direction, &ct)
					if hitIndex < 0 {
						break
					}
					ct[1]++
					s := &ptSpheres[hitIndex]
					if s.emit > 0.0 {
						radiance.x += throughput.x * s.emit
						radiance.y += throughput.y * s.emit
						radiance.z += throughput.z * s.emit
						break
					}
					throughput.x *= s.cr
					throughput.y *= s.cg
					throughput.z *= s.cb
					if bounce >= 2 {
						prob := maxf(0.1, minf(0.95, maxf(throughput.x, maxf(throughput.y, throughput.z))))
						state = ptRng(state)
						ct[5]++
						if ptUnit(state) > prob {
							break
						}
						throughput.x /= prob
						throughput.y /= prob
						throughput.z /= prob
					}
					state = ptRng(state)
					rx := ptUnit(state)*float32(2.0) - float32(1.0)
					state = ptRng(state)
					ry := ptUnit(state)*float32(2.0) - float32(1.0)
					state = ptRng(state)
					rz := ptUnit(state)*float32(2.0) - float32(1.0)
					ct[5] += 3
					hemi := vnorm(vec3{rx, ry, rz})
					if vdot(hemi, hitN) < 0.0 {
						hemi = vmul(hemi, -1.0)
					}
					origin = vadd(hitP, vmul(hitN, ptEpsilon))
					direction = hemi
					ct[0]++
				}
				ar += radiance.x
				ag += radiance.y
				ab += radiance.z
			}
			off := int(pixel) * 4
			fb[off] = tone(ar / fSPP)
			fb[off+1] = tone(ag / fSPP)
			fb[off+2] = tone(ab / fSPP)
			fb[off+3] = 255
			ct[7] += 4
		}
	}

	if fbLen > 0 {
		js.CopyBytesToJS(framebufferJs, fb)
	}
	ctBytes := unsafe.Slice((*byte)(unsafe.Pointer(&ct[0])), len(ct)*4)
	js.CopyBytesToJS(asUint8Array(countersJs), ctBytes)
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	kernel := &pathTracerKernel{
		fb: make([]byte, 16*16*4),
	}
	obj := js.Global().Get("Object").New()
	obj.Set("render", js.FuncOf(kernel.render))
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
