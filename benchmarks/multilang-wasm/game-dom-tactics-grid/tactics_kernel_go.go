//go:build js && wasm

// game-dom-tactics-grid Go / Wasm (Track A) kernel — exact mirror of
// tactics_kernel.dart and tactics_kernel.c.
//
// The 60-turn / 240-action tactics loop over the frozen 7,064-byte fixture:
// BFS pathfinding on a 64x64 grid, Bresenham line-of-sight, and the seven
// per-quarter-turn digests.

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	tacticsGridCells    = 4096
	tacticsUnits        = 128
	tacticsActions      = 240
	tacticsFixtureBytes = 7064
	tacticsMapOffset    = 24
)

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

type tacticsKernel struct {
	fixture   [tacticsFixtureBytes]byte
	queue     [tacticsGridCells]uint16
	seen      [tacticsGridCells]uint16
	parent    [tacticsGridCells]int16
	occupancy [tacticsGridCells]int16
	hp        [tacticsUnits]uint8
	team      [tacticsUnits]uint8
	position  [tacticsUnits]uint16

	stamp      uint16
	state      uint32
	expanded   uint32
	los        uint32
	fixtureLen int
	results    [13]uint32
}

var globalKernel = &tacticsKernel{}

func (k *tacticsKernel) read16(at int) uint32 {
	return uint32(k.fixture[at]) | (uint32(k.fixture[at+1]) << 8)
}

func (k *tacticsKernel) read32(at int) uint32 {
	return k.read16(at) | (k.read16(at+2) << 16)
}

func tacticsMix(h, v uint32) uint32 {
	return (h ^ v) * 16777619
}

func tacticsAbs(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func (k *tacticsKernel) path(start, goal int) bool {
	k.stamp++
	head := 0
	tail := 1
	k.queue[0] = uint16(start)
	k.seen[start] = k.stamp
	k.parent[start] = -1
	for head < tail {
		node := int(k.queue[head])
		head++
		k.expanded++
		if node == goal {
			break
		}
		x := node & 63
		y := node >> 6
		for i := 0; i < 4; i++ {
			var next int
			switch i {
			case 0:
				if y > 0 {
					next = node - 64
				} else {
					next = -1
				}
			case 1:
				if x > 0 {
					next = node - 1
				} else {
					next = -1
				}
			case 2:
				if x < 63 {
					next = node + 1
				} else {
					next = -1
				}
			default:
				if y < 63 {
					next = node + 64
				} else {
					next = -1
				}
			}
			if next < 0 {
				continue
			}
			if k.seen[next] == k.stamp ||
				k.fixture[tacticsMapOffset+next] == 3 ||
				(k.occupancy[next] >= 0 && next != goal) {
				continue
			}
			k.seen[next] = k.stamp
			k.parent[next] = int16(node)
			k.queue[tail] = uint16(next)
			tail++
		}
	}
	if k.seen[goal] != k.stamp {
		return false
	}
	node := goal
	for node >= 0 {
		k.state = tacticsMix(k.state, uint32(node))
		node = int(k.parent[node])
	}
	return true
}

func (k *tacticsKernel) visible(start, goal int) bool {
	x0 := start & 63
	y0 := start >> 6
	x1 := goal & 63
	y1 := goal >> 6
	dx := tacticsAbs(x1 - x0)
	sx := -1
	if x0 < x1 {
		sx = 1
	}
	dy := -tacticsAbs(y1 - y0)
	sy := -1
	if y0 < y1 {
		sy = 1
	}
	errVal := dx + dy
	for {
		k.los++
		node := x0 + y0*64
		if node != start && node != goal && k.fixture[tacticsMapOffset+node] == 3 {
			return false
		}
		if x0 == x1 && y0 == y1 {
			return true
		}
		twice := 2 * errVal
		if twice >= dy {
			errVal += dy
			x0 += sx
		}
		if twice <= dx {
			errVal += dx
			y0 += sy
		}
	}
}

func (k *tacticsKernel) stageTacticsTrace(this js.Value, args []js.Value) any {
	fixtureJs := args[0]
	k.fixtureLen = args[2].Int()
	if k.fixtureLen == tacticsFixtureBytes {
		js.CopyBytesToGo(k.fixture[:], fixtureJs)
	}
	return nil
}

func (k *tacticsKernel) runTacticsTrace() int32 {
	if k.fixtureLen != tacticsFixtureBytes {
		return 1
	}
	if k.read32(0) != 64 || k.read32(8) != 128 {
		return 2
	}

	for cell := 0; cell < tacticsGridCells; cell++ {
		k.seen[cell] = 0
		k.occupancy[cell] = -1
	}

	const unitOffset = tacticsMapOffset + tacticsGridCells
	const actionOffset = unitOffset + tacticsUnits*8

	for unit := 0; unit < tacticsUnits; unit++ {
		at := unitOffset + unit*8
		pos := k.read16(at) + k.read16(at+2)*64
		k.position[unit] = uint16(pos)
		k.hp[unit] = k.fixture[at+4]
		k.team[unit] = k.fixture[at+5] & 1
		if k.occupancy[pos] < 0 {
			k.occupancy[pos] = int16(unit)
		}
	}

	k.stamp = 0
	k.state = 0x5d7219af
	k.expanded = 0
	k.los = 0
	var turns, updates, mutations uint32
	selected := uint32(k.position[0])
	focused := selected
	var initiative uint32

	var finalUnit, finalOccupancy, finalInitiative, finalObjective uint32
	var finalDom, finalFocus, finalAccessibility uint32

	for action := 0; action < tacticsActions; action++ {
		at := actionOffset + action*8
		typ := uint32(k.fixture[at])
		unit := uint32(k.fixture[at+1])
		from := int(k.read16(at + 2))
		target := uint32(k.read16(at + 4))
		turnId := k.read16(at + 6)

		if action%4 == 0 {
			turns++
			initiative = (turnId * 7) & 127
			mutations++
		}
		if typ == 0 {
			selected = uint32(k.position[unit])
			focused = selected
			updates++
			mutations += 2
		}
		if typ == 1 &&
			k.path(int(k.position[unit]), int(target)) &&
			(k.occupancy[target] < 0 || int(k.occupancy[target]) == int(unit)) {
			if int(k.occupancy[k.position[unit]]) == int(unit) {
				k.occupancy[k.position[unit]] = -1
			}
			k.position[unit] = uint16(target)
			k.occupancy[target] = int16(unit)
			selected = target
			focused = target
			updates++
			mutations += 3
		}
		if (typ == 2 || typ == 4) && k.visible(from, int(target)) {
			targetUnit := k.occupancy[target]
			if targetUnit >= 0 {
				var damage uint8 = 1
				if typ == 4 {
					damage = 3
				}
				if k.hp[targetUnit] > damage {
					k.hp[targetUnit] -= damage
				} else {
					k.hp[targetUnit] = 0
				}
				updates++
				mutations++
			}
		}
		if typ == 3 {
			initiative = (initiative + 1) & 127
			mutations++
		}
		k.state = tacticsMix(
			k.state,
			typ^unit^uint32(k.hp[unit])^uint32(k.position[unit])^selected^turnId,
		)

		if (action+1)%4 == 0 {
			var unitDigest uint32 = 0x9216d5d9
			var occupancyDigest uint32 = 0x8979fb1b
			initiativeDigest := tacticsMix(0xd1310ba6, initiative)
			var objectiveDigest uint32 = 0x98dfb5ac
			var domDigest uint32 = 0x2ffd72db
			focusDigest := tacticsMix(0xd01adfb7, focused)
			var accessibilityDigest uint32 = 0xb8e1afed
			var objectives0, objectives1 uint32

			for i := uint32(0); i < tacticsUnits; i++ {
				unitDigest = tacticsMix(
					tacticsMix(tacticsMix(unitDigest, i), uint32(k.position[i])),
					uint32(k.hp[i])^(uint32(k.team[i])<<8),
				)
				initiativeDigest = tacticsMix(initiativeDigest, (i+initiative)&127)
				if k.fixture[tacticsMapOffset+int(k.position[i])] == 2 && k.hp[i] > 0 {
					if k.team[i] != 0 {
						objectives1++
					} else {
						objectives0++
					}
				}
			}
			objectiveDigest = tacticsMix(tacticsMix(objectiveDigest, objectives0), objectives1)

			for cell := uint32(0); cell < tacticsGridCells; cell++ {
				occupant := int32(k.occupancy[cell])
				var isSelected, isFocused uint32
				if cell == selected {
					isSelected = 1
				}
				if cell == focused {
					isFocused = 1
				}
				var occVal uint32
				if occupant < 0 {
					occVal = 0xffffffff
				} else {
					occVal = uint32(occupant)
				}
				occupancyDigest = tacticsMix(occupancyDigest, occVal)
				domDigest = tacticsMix(
					tacticsMix(tacticsMix(domDigest, cell), uint32(k.fixture[tacticsMapOffset+int(cell)])),
					uint32(occupant+1)^(isSelected<<16)^(isFocused<<17),
				)
				var unitState uint32
				if occupant >= 0 {
					unitState = uint32(k.hp[occupant]) ^ (uint32(k.team[occupant]) << 8)
				}
				accessibilityDigest = tacticsMix(
					tacticsMix(accessibilityDigest, 0x67726964),
					isSelected^(isFocused<<1)^(unitState<<2),
				)
			}

			k.state = tacticsMix(k.state, unitDigest)
			k.state = tacticsMix(k.state, occupancyDigest)
			k.state = tacticsMix(k.state, initiativeDigest)
			k.state = tacticsMix(k.state, objectiveDigest)
			k.state = tacticsMix(k.state, domDigest)
			k.state = tacticsMix(k.state, focusDigest)
			k.state = tacticsMix(k.state, accessibilityDigest)
			mutations += 2

			finalUnit = unitDigest
			finalOccupancy = occupancyDigest
			finalInitiative = initiativeDigest
			finalObjective = objectiveDigest
			finalDom = domDigest
			finalFocus = focusDigest
			finalAccessibility = accessibilityDigest
		}
	}

	k.results[0] = k.state
	k.results[1] = finalUnit
	k.results[2] = finalOccupancy
	k.results[3] = finalInitiative
	k.results[4] = finalObjective
	k.results[5] = finalDom
	k.results[6] = finalFocus
	k.results[7] = finalAccessibility
	k.results[8] = turns
	k.results[9] = k.expanded
	k.results[10] = k.los
	k.results[11] = updates
	k.results[12] = mutations
	return 0
}

//go:wasmexport tactics_trace_staged
func tacticsTraceStaged() int32 {
	return globalKernel.runTacticsTrace()
}

//go:wasmexport tactics_trace_out
func tacticsTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func (k *tacticsKernel) readTacticsTraceOut(this js.Value, args []js.Value) any {
	resBytes := unsafe.Slice((*byte)(unsafe.Pointer(&k.results[0])), len(k.results)*4)
	js.CopyBytesToJS(asUint8Array(args[0]), resBytes)
	return nil
}

func (k *tacticsKernel) tacticsTrace(this js.Value, args []js.Value) any {
	k.stageTacticsTrace(this, args)
	status := k.runTacticsTrace()
	if status != 0 {
		return int(status)
	}
	k.readTacticsTraceOut(this, args[1:2])
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	stageFn := js.FuncOf(globalKernel.stageTacticsTrace)
	readFn := js.FuncOf(globalKernel.readTacticsTraceOut)
	legacyFn := js.FuncOf(globalKernel.tacticsTrace)
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	})
	defer stageFn.Release()
	defer readFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_tactics_trace", stageFn)
	obj.Set("read_tactics_trace_out", readFn)
	obj.Set("tactics_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
