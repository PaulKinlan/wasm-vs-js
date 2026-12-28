// simulation-rigid-body-2d Go/Wasm kernel (Track A) — exact mirror of
// rigid_engine.dart, rigid_engine.c, and engine.js: 500-body 2D physics with
// SAT collision, joints, torque, quantized state, and checkpoints in strict f32.

package main

import (
	"math"
	"sync"
	"syscall/js"
	"unsafe"
)

const (
	kBodies         = 500
	kJoints         = 19
	kHeaderBytes    = 96
	kBodyWords      = 11
	kJointBytes     = 32
	kMaxPairs       = 8192
	kMaxCheckpoints = 6
	kStateValues    = kBodies * 6
	kPI             = float32(3.1415927410125732)
	kTAU            = float32(6.2831854820251465)

	cSin3 = float32(-1.0 / 6.0)
	cSin5 = float32(1.0 / 120.0)
	cSin7 = float32(-1.0 / 5040.0)
	cCos2 = float32(-1.0 / 2.0)
	cCos4 = float32(1.0 / 24.0)
	cCos6 = float32(-1.0 / 720.0)
)

var uint8ArrayCtor js.Value

type rigidState struct {
	fixture []byte

	x          [kBodies]float32
	y          [kBodies]float32
	angle      [kBodies]float32
	vx         [kBodies]float32
	vy         [kBodies]float32
	omega      [kBodies]float32
	invMass    [kBodies]float32
	invInertia [kBodies]float32
	halfX      [kBodies]float32
	halfY      [kBodies]float32
	torque     [kBodies]float32
	cosine     [kBodies]float32
	sine       [kBodies]float32
	extentX    [kBodies]float32
	extentY    [kBodies]float32

	jointA         [kJoints]uint32
	jointB         [kJoints]uint32
	localAx        [kJoints]float32
	localAy        [kJoints]float32
	localBx        [kJoints]float32
	localBy        [kJoints]float32
	jointRest      [kJoints]float32
	jointStiffness [kJoints]float32

	order       [kBodies]uint32
	pairA       [kMaxPairs]uint32
	pairB       [kMaxPairs]uint32
	counters    [16]uint32
	checkpoints [kMaxCheckpoints * kStateValues]float32

	mNx          float32
	mNy          float32
	mPenetration float32
	mCx          float32
	mCy          float32

	jA   uint32
	jB   uint32
	jRax float32
	jRay float32
	jRbx float32
	jRby float32
	jLen float32
	jNx  float32
	jNy  float32
}

var eng rigidState

func absf(a float32) float32 {
	if a < 0 {
		return -a
	}
	return a
}

func sqrtf(a float32) float32 {
	return float32(math.Sqrt(float64(a)))
}

func wrap(a float32) float32 {
	for a > kPI {
		a -= kTAU
	}
	for a < -kPI {
		a += kTAU
	}
	return a
}

func sinApprox(x float32) float32 {
	x = wrap(x)
	x2 := x * x
	return x + (x*x2)*(cSin3+x2*(cSin5+x2*cSin7))
}

func cosApprox(x float32) float32 {
	x = wrap(x)
	x2 := x * x
	return 1.0 + x2*(cCos2+x2*(cCos4+x2*cCos6))
}

func quantize(a float32) float32 {
	s := a * 1000.0
	var r int32
	if s < 0 {
		r = int32(s - 0.5)
	} else {
		r = int32(s + 0.5)
	}
	return float32(r) / 1000.0
}

func cross(ax, ay, bx, by float32) float32 {
	return ax*by - ay*bx
}

func clampf(v, lo, hi float32) float32 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func (s *rigidState) u32(o int) uint32 {
	b := s.fixture
	return uint32(b[o]) |
		(uint32(b[o+1]) << 8) |
		(uint32(b[o+2]) << 16) |
		(uint32(b[o+3]) << 24)
}

func (s *rigidState) f32at(o int) float32 {
	return math.Float32frombits(s.u32(o))
}

func (s *rigidState) updateBasis() {
	for i := 0; i < kBodies; i++ {
		c := cosApprox(s.angle[i])
		sn := sinApprox(s.angle[i])
		s.cosine[i] = c
		s.sine[i] = sn
		s.extentX[i] = absf(c)*s.halfX[i] + absf(sn)*s.halfY[i]
		s.extentY[i] = absf(sn)*s.halfX[i] + absf(c)*s.halfY[i]
	}
}

func (s *rigidState) sat(a, b uint32) bool {
	dx := s.x[b] - s.x[a]
	dy := s.y[b] - s.y[a]
	minimum := float32(3.402823e38)
	var nx, ny float32
	axes := [8]float32{
		s.cosine[a], s.sine[a], -s.sine[a], s.cosine[a],
		s.cosine[b], s.sine[b], -s.sine[b], s.cosine[b],
	}
	for k := 0; k < 4; k++ {
		ax := axes[k*2]
		ay := axes[k*2+1]
		d := dx*ax + dy*ay
		au := absf(ax*s.cosine[a] + ay*s.sine[a])
		av := absf(ax*(-s.sine[a]) + ay*s.cosine[a])
		bu := absf(ax*s.cosine[b] + ay*s.sine[b])
		bv := absf(ax*(-s.sine[b]) + ay*s.cosine[b])
		radius := s.halfX[a]*au + s.halfY[a]*av + s.halfX[b]*bu + s.halfY[b]*bv
		overlap := radius - absf(d)
		if overlap <= 0 {
			return false
		}
		if overlap < minimum {
			minimum = overlap
			sign := float32(1.0)
			if d < 0 {
				sign = -1.0
			}
			nx = ax * sign
			ny = ay * sign
		}
	}
	sau := float32(1.0)
	if nx*s.cosine[a]+ny*s.sine[a] < 0 {
		sau = -1.0
	}
	sav := float32(1.0)
	if nx*(-s.sine[a])+ny*s.cosine[a] < 0 {
		sav = -1.0
	}
	sbu := float32(1.0)
	if (-nx)*s.cosine[b]+(-ny)*s.sine[b] < 0 {
		sbu = -1.0
	}
	sbv := float32(1.0)
	if (-nx)*(-s.sine[b])+(-ny)*s.cosine[b] < 0 {
		sbv = -1.0
	}
	sax := s.x[a] + sau*s.halfX[a]*s.cosine[a] + sav*s.halfY[a]*(-s.sine[a])
	say := s.y[a] + sau*s.halfX[a]*s.sine[a] + sav*s.halfY[a]*s.cosine[a]
	sbx := s.x[b] + sbu*s.halfX[b]*s.cosine[b] + sbv*s.halfY[b]*(-s.sine[b])
	sby := s.y[b] + sbu*s.halfX[b]*s.sine[b] + sbv*s.halfY[b]*s.cosine[b]
	s.mNx = nx
	s.mNy = ny
	s.mPenetration = minimum
	s.mCx = (sax + sbx) * 0.5
	s.mCy = (say + sby) * 0.5
	return true
}

func (s *rigidState) groundManifold(i uint32) bool {
	su := float32(1.0)
	if s.sine[i] > 0 {
		su = -1.0
	}
	sv := float32(1.0)
	if s.cosine[i] > 0 {
		sv = -1.0
	}
	rx := su*s.halfX[i]*s.cosine[i] + sv*s.halfY[i]*(-s.sine[i])
	ry := su*s.halfX[i]*s.sine[i] + sv*s.halfY[i]*s.cosine[i]
	lowest := s.y[i] + ry
	if lowest >= 0 {
		return false
	}
	s.mNx = 0
	s.mNy = -1.0
	s.mPenetration = -lowest
	s.mCx = s.x[i] + rx
	s.mCy = 0
	return true
}

func (s *rigidState) buildPairs() uint32 {
	s.updateBasis()
	for k := 1; k < kBodies; k++ {
		id := s.order[k]
		at := k
		key := s.x[id] - s.extentX[id]
		for at > 0 {
			p := s.order[at-1]
			pk := s.x[p] - s.extentX[p]
			if pk < key || (pk == key && p < id) {
				break
			}
			s.order[at] = p
			at--
		}
		s.order[at] = id
	}
	var count uint32
	for l := 0; l < kBodies; l++ {
		a := s.order[l]
		mx := s.x[a] + s.extentX[a]
		for r := l + 1; r < kBodies; r++ {
			b := s.order[r]
			if s.x[b]-s.extentX[b] > mx {
				break
			}
			s.counters[1]++
			if absf(s.y[b]-s.y[a]) <= s.extentY[a]+s.extentY[b] {
				if count >= kMaxPairs {
					return 0xffffffff
				}
				s.pairA[count] = a
				s.pairB[count] = b
				count++
			}
		}
	}
	return count
}

func (s *rigidState) contactVelocity(a uint32, b int32, restitution, friction float32) {
	rax := s.mCx - s.x[a]
	ray := s.mCy - s.y[a]
	vax := s.vx[a] - s.omega[a]*ray
	vay := s.vy[a] + s.omega[a]*rax
	inverse := s.invMass[a]
	var rbx, rby, vbx, vby float32
	if b >= 0 {
		bi := uint32(b)
		rbx = s.mCx - s.x[bi]
		rby = s.mCy - s.y[bi]
		vbx = s.vx[bi] - s.omega[bi]*rby
		vby = s.vy[bi] + s.omega[bi]*rbx
		inverse += s.invMass[bi]
	}
	rna := cross(rax, ray, s.mNx, s.mNy)
	denom := inverse + rna*rna*s.invInertia[a]
	var rnb float32
	if b >= 0 {
		bi := uint32(b)
		rnb = cross(rbx, rby, s.mNx, s.mNy)
		denom += rnb * rnb * s.invInertia[bi]
	}
	relx := vbx - vax
	rely := vby - vay
	nv := relx*s.mNx + rely*s.mNy
	if nv >= 0 || denom <= 0 {
		return
	}
	impulse := (-(1.0 + restitution) * nv) / denom
	ix := impulse * s.mNx
	iy := impulse * s.mNy
	s.vx[a] -= ix * s.invMass[a]
	s.vy[a] -= iy * s.invMass[a]
	s.omega[a] -= rna * impulse * s.invInertia[a]
	if b >= 0 {
		bi := uint32(b)
		s.vx[bi] += ix * s.invMass[bi]
		s.vy[bi] += iy * s.invMass[bi]
		s.omega[bi] += rnb * impulse * s.invInertia[bi]
	}
	s.counters[5]++
	if rna != 0 {
		s.counters[7]++
	}
	if b >= 0 && rnb != 0 {
		s.counters[7]++
	}
	tx := -s.mNy
	ty := s.mNx
	rta := cross(rax, ray, tx, ty)
	tden := inverse + rta*rta*s.invInertia[a]
	var rtb float32
	if b >= 0 {
		bi := uint32(b)
		rtb = cross(rbx, rby, tx, ty)
		tden += rtb * rtb * s.invInertia[bi]
	}
	ti := clampf(-(relx*tx+rely*ty)/tden, (-friction)*impulse, friction*impulse)
	fx := ti * tx
	fy := ti * ty
	s.vx[a] -= fx * s.invMass[a]
	s.vy[a] -= fy * s.invMass[a]
	s.omega[a] -= rta * ti * s.invInertia[a]
	if b >= 0 {
		bi := uint32(b)
		s.vx[bi] += fx * s.invMass[bi]
		s.vy[bi] += fy * s.invMass[bi]
		s.omega[bi] += rtb * ti * s.invInertia[bi]
	}
	s.counters[6]++
}

func (s *rigidState) contactPosition(a uint32, b int32) int {
	depth := s.mPenetration - 0.001
	if depth <= 0 {
		return 0
	}
	den := s.invMass[a]
	if b >= 0 {
		den += s.invMass[uint32(b)]
	}
	if den <= 0 {
		return 0
	}
	corr := depth
	if b >= 0 && corr >= 0.05 {
		corr = 0.05
	}
	imp := corr / den
	ix := imp * s.mNx
	iy := imp * s.mNy
	s.x[a] -= ix * s.invMass[a]
	s.y[a] -= iy * s.invMass[a]
	if b >= 0 {
		bi := uint32(b)
		s.x[bi] += ix * s.invMass[bi]
		s.y[bi] += iy * s.invMass[bi]
	}
	return 1
}

func (s *rigidState) jointGeometry(j uint32) {
	a := s.jointA[j]
	b := s.jointB[j]
	rax := s.localAx[j]*s.cosine[a] + s.localAy[j]*(-s.sine[a])
	ray := s.localAx[j]*s.sine[a] + s.localAy[j]*s.cosine[a]
	rbx := s.localBx[j]*s.cosine[b] + s.localBy[j]*(-s.sine[b])
	rby := s.localBx[j]*s.sine[b] + s.localBy[j]*s.cosine[b]
	dx := (s.x[b] + rbx) - (s.x[a] + rax)
	dy := (s.y[b] + rby) - (s.y[a] + ray)
	length := sqrtf(dx*dx + dy*dy)
	s.jA = a
	s.jB = b
	s.jRax = rax
	s.jRay = ray
	s.jRbx = rbx
	s.jRby = rby
	s.jLen = length
	if length > 0.000001 {
		s.jNx = dx / length
		s.jNy = dy / length
	} else {
		s.jNx = 1.0
		s.jNy = 0.0
	}
}

func (s *rigidState) jointVelocity(j uint32) {
	s.jointGeometry(j)
	a := s.jA
	b := s.jB
	vax := s.vx[a] - s.omega[a]*s.jRay
	vay := s.vy[a] + s.omega[a]*s.jRax
	vbx := s.vx[b] - s.omega[b]*s.jRby
	vby := s.vy[b] + s.omega[b]*s.jRbx
	rna := cross(s.jRax, s.jRay, s.jNx, s.jNy)
	rnb := cross(s.jRbx, s.jRby, s.jNx, s.jNy)
	den := s.invMass[a] + s.invMass[b] + rna*rna*s.invInertia[a] + rnb*rnb*s.invInertia[b]
	if den <= 0 {
		return
	}
	imp := -((vbx-vax)*s.jNx + (vby-vay)*s.jNy) / den
	ix := imp * s.jNx
	iy := imp * s.jNy
	s.vx[a] -= ix * s.invMass[a]
	s.vy[a] -= iy * s.invMass[a]
	s.omega[a] -= rna * imp * s.invInertia[a]
	s.vx[b] += ix * s.invMass[b]
	s.vy[b] += iy * s.invMass[b]
	s.omega[b] += rnb * imp * s.invInertia[b]
	s.counters[8]++
}

func (s *rigidState) jointPosition(j uint32) {
	s.jointGeometry(j)
	a := s.jA
	b := s.jB
	den := s.invMass[a] + s.invMass[b]
	if den <= 0 {
		return
	}
	imp := clampf(s.jLen-s.jointRest[j], -0.05, 0.05) * s.jointStiffness[j] / den
	ix := imp * s.jNx
	iy := imp * s.jNy
	s.x[a] += ix * s.invMass[a]
	s.y[a] += iy * s.invMass[a]
	s.x[b] -= ix * s.invMass[b]
	s.y[b] -= iy * s.invMass[b]
	s.counters[8]++
}

func (s *rigidState) quantizeState() {
	for i := 0; i < kBodies; i++ {
		s.x[i] = quantize(s.x[i])
		s.y[i] = quantize(s.y[i])
		s.angle[i] = quantize(wrap(s.angle[i]))
		s.vx[i] = quantize(s.vx[i])
		s.vy[i] = quantize(s.vy[i])
		s.omega[i] = quantize(s.omega[i])
	}
}

func (s *rigidState) snapshot(cp uint32) {
	at := int(cp) * kStateValues
	for i := 0; i < kBodies; i++ {
		s.checkpoints[at] = s.x[i]
		s.checkpoints[at+1] = s.y[i]
		s.checkpoints[at+2] = s.angle[i]
		s.checkpoints[at+3] = s.vx[i]
		s.checkpoints[at+4] = s.vy[i]
		s.checkpoints[at+5] = s.omega[i]
		at += 6
	}
}

var (
	stagedSteps int
	stagedEvery int
)

func stageRun(_ js.Value, args []js.Value) any {
	fixtureJs := args[0]
	stagedSteps = args[1].Int()
	stagedEvery = args[2].Int()

	fixtureLen := fixtureJs.Get("byteLength").Int()
	if cap(eng.fixture) < fixtureLen {
		eng.fixture = make([]byte, fixtureLen)
	}
	eng.fixture = eng.fixture[:fixtureLen]
	if fixtureLen > 0 {
		js.CopyBytesToGo(eng.fixture, fixtureJs)
	}
	return nil
}

//go:wasmexport run_staged
func runStaged() int32 {
	timesteps := stagedSteps
	checkpointEvery := stagedEvery
	fixtureLen := len(eng.fixture)

	if fixtureLen < kHeaderBytes ||
		eng.u32(8) != 2 ||
		eng.u32(12) != kBodies ||
		eng.u32(16) > kJoints ||
		timesteps <= 0 ||
		timesteps > 1800 ||
		checkpointEvery <= 0 ||
		(timesteps+checkpointEvery-1)/checkpointEvery > kMaxCheckpoints {
		return 1
	}

	jointCount := eng.u32(16)
	velIters := eng.u32(24)
	posIters := eng.u32(28)
	torqueSteps := eng.u32(68)
	dt := eng.f32at(40)
	gravity := eng.f32at(44)
	restitution := eng.f32at(48)
	friction := eng.f32at(52)
	linearDamping := eng.f32at(60)
	angularDamping := eng.f32at(64)

	for i := 0; i < 16; i++ {
		eng.counters[i] = 0
	}
	for i := 0; i < kBodies; i++ {
		o := kHeaderBytes + i*kBodyWords*4
		eng.x[i] = eng.f32at(o)
		eng.y[i] = eng.f32at(o + 4)
		eng.angle[i] = eng.f32at(o + 8)
		eng.vx[i] = eng.f32at(o + 12)
		eng.vy[i] = eng.f32at(o + 16)
		eng.omega[i] = eng.f32at(o + 20)
		eng.invMass[i] = eng.f32at(o + 24)
		eng.invInertia[i] = eng.f32at(o + 28)
		eng.halfX[i] = eng.f32at(o + 32)
		eng.halfY[i] = eng.f32at(o + 36)
		eng.torque[i] = eng.f32at(o + 40)
		eng.order[i] = uint32(i)
	}
	jb := kHeaderBytes + kBodies*kBodyWords*4
	for j := uint32(0); j < jointCount; j++ {
		o := jb + int(j)*kJointBytes
		eng.jointA[j] = eng.u32(o)
		eng.jointB[j] = eng.u32(o + 4)
		eng.localAx[j] = eng.f32at(o + 8)
		eng.localAy[j] = eng.f32at(o + 12)
		eng.localBx[j] = eng.f32at(o + 16)
		eng.localBy[j] = eng.f32at(o + 20)
		eng.jointRest[j] = eng.f32at(o + 24)
		eng.jointStiffness[j] = eng.f32at(o + 28)
	}

	var cp uint32
	ts := uint32(timesteps)
	ce := uint32(checkpointEvery)
	for step := uint32(0); step < ts; step++ {
		for i := 0; i < kBodies; i++ {
			eng.vy[i] += gravity * dt
			if step < torqueSteps && eng.torque[i] != 0 {
				eng.omega[i] += eng.torque[i] * eng.invInertia[i] * dt
				eng.counters[9]++
			}
			eng.vx[i] *= linearDamping
			eng.vy[i] *= linearDamping
			eng.omega[i] *= angularDamping
			eng.x[i] += eng.vx[i] * dt
			eng.y[i] += eng.vy[i] * dt
			eng.angle[i] = wrap(eng.angle[i] + eng.omega[i]*dt)
		}
		eng.quantizeState()
		pairs := eng.buildPairs()
		if pairs == 0xffffffff {
			return 2
		}
		for it := uint32(0); it < velIters; it++ {
			eng.counters[10]++
			eng.updateBasis()
			for i := uint32(0); i < kBodies; i++ {
				if eng.groundManifold(i) {
					eng.counters[3]++
					eng.counters[4]++
					eng.contactVelocity(i, -1, restitution, friction)
				}
			}
			for p := uint32(0); p < pairs; p++ {
				eng.counters[2]++
				if eng.sat(eng.pairA[p], eng.pairB[p]) {
					eng.counters[3]++
					eng.counters[4]++
					eng.contactVelocity(eng.pairA[p], int32(eng.pairB[p]), restitution, friction)
				}
			}
			for j := uint32(0); j < jointCount; j++ {
				eng.jointVelocity(j)
			}
			eng.quantizeState()
		}
		for it := uint32(0); it < posIters; it++ {
			eng.counters[11]++
			pairs = eng.buildPairs()
			if pairs == 0xffffffff {
				return 2
			}
			for i := uint32(0); i < kBodies; i++ {
				if eng.groundManifold(i) {
					eng.counters[3]++
					eng.counters[4]++
					eng.contactPosition(i, -1)
				}
			}
			for p := uint32(0); p < pairs; p++ {
				eng.counters[2]++
				if eng.sat(eng.pairA[p], eng.pairB[p]) {
					eng.counters[3]++
					eng.counters[4]++
					eng.contactPosition(eng.pairA[p], int32(eng.pairB[p]))
				}
			}
			eng.updateBasis()
			for j := uint32(0); j < jointCount; j++ {
				eng.jointPosition(j)
			}
			eng.updateBasis()
			for i := uint32(0); i < kBodies; i++ {
				if eng.groundManifold(i) {
					eng.counters[3]++
					eng.counters[4]++
					eng.contactPosition(i, -1)
				}
			}
			eng.quantizeState()
		}
		eng.counters[0]++
		if (step+1)%ce == 0 || step+1 == ts {
			eng.snapshot(cp)
			cp++
		}
	}
	eng.counters[12] = cp * kStateValues
	return 0
}

func runSim(this js.Value, args []js.Value) any {
	stageRun(this, args)
	return int(runStaged())
}

func resultPtr(_ js.Value, _ []js.Value) any {
	return 0
}

func getCounters(_ js.Value, _ []js.Value) any {
	u8 := uint8ArrayCtor.New(13 * 4)
	src := unsafe.Slice((*byte)(unsafe.Pointer(&eng.counters[0])), 13*4)
	js.CopyBytesToJS(u8, src)
	return u8.Get("buffer")
}

func getCheckpoints(_ js.Value, _ []js.Value) any {
	n := int(eng.counters[12])
	u8 := uint8ArrayCtor.New(n * 4)
	if n > 0 {
		src := unsafe.Slice((*byte)(unsafe.Pointer(&eng.checkpoints[0])), n*4)
		js.CopyBytesToJS(u8, src)
	}
	return u8.Get("buffer")
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	var disposeOnce sync.Once

	obj := js.Global().Get("Object").New()
	obj.Set("stage_run", js.FuncOf(stageRun))
	obj.Set("run", js.FuncOf(runSim))
	obj.Set("result_ptr", js.FuncOf(resultPtr))
	obj.Set("counters", js.FuncOf(getCounters))
	obj.Set("checkpoints", js.FuncOf(getCheckpoints))
	obj.Set("__dispose", js.FuncOf(func(_ js.Value, _ []js.Value) any {
		disposeOnce.Do(func() { close(done) })
		return nil
	}))
	js.Global().Set("goKernels", obj)

	<-done
}
