//go:build js && wasm

// game-canvas-entity-pathfinding Go / Wasm (Track A) kernel — exact mirror of
// pathfinding_kernel.dart and pathfinding_kernel.c.
//
// Runs 128 A* pathfinding requests on a 256x256 grid followed by a 1,800-frame
// 4,096-entity ECS update over the frozen 106,552-byte fixture
// (game-canvas-entity-pathfinding-v1.bin), writing the seven digests and five
// counters into a caller-owned Uint32Array.

package main

import (
	"syscall/js"
	"unsafe"
)

const (
	pfFixtureBytes = 106552
	pfGridCells    = 65536
	pfHeapCapacity = 131072
	pfEntities     = 4096
)

var uint8ArrayCtor js.Value

func asUint8Array(v js.Value) js.Value {
	return uint8ArrayCtor.New(v.Get("buffer"), v.Get("byteOffset"), v.Get("byteLength"))
}

type pathfindingKernel struct {
	fixture     [pfFixtureBytes]byte
	astarG      [pfGridCells]int32
	astarParent [pfGridCells]int32
	astarSeen   [pfGridCells]uint16
	astarClosed [pfGridCells]uint16
	heapNode    [pfHeapCapacity]uint32
	heapF       [pfHeapCapacity]uint32
	entityX     [pfEntities]uint16
	entityY     [pfEntities]uint16
	entityVx    [pfEntities]int8
	entityVy    [pfEntities]int8

	heapLength         int
	frontierOperations uint32
	poppedF            uint32
	fixtureLen         int
	results            [12]uint32
}

var globalKernel = &pathfindingKernel{}

func (k *pathfindingKernel) read16(at int) uint32 {
	return uint32(k.fixture[at]) | (uint32(k.fixture[at+1]) << 8)
}

func (k *pathfindingKernel) read32(at int) uint32 {
	return k.read16(at) | (k.read16(at+2) << 16)
}

func pfMix(h, v uint32) uint32 {
	return (h ^ v) * 16777619
}

func pfAbs(v int32) int32 {
	if v < 0 {
		return -v
	}
	return v
}

func pfHeapLess(af, an, bf, bn uint32) bool {
	if af != bf {
		return af < bf
	}
	return an < bn
}

func (k *pathfindingKernel) heapPush(node, f uint32) bool {
	if k.heapLength >= pfHeapCapacity {
		return false
	}
	k.frontierOperations++
	index := k.heapLength
	k.heapLength++
	for index > 0 {
		up := (index - 1) >> 1
		if !pfHeapLess(f, node, k.heapF[up], k.heapNode[up]) {
			break
		}
		k.heapF[index] = k.heapF[up]
		k.heapNode[index] = k.heapNode[up]
		index = up
	}
	k.heapF[index] = f
	k.heapNode[index] = node
	return true
}

func (k *pathfindingKernel) heapPop() uint32 {
	k.frontierOperations++
	firstNode := k.heapNode[0]
	k.poppedF = k.heapF[0]
	k.heapLength--
	lastIndex := k.heapLength
	if k.heapLength > 0 {
		lastNode := k.heapNode[lastIndex]
		lastF := k.heapF[lastIndex]
		index := 0
		for {
			left := (index << 1) + 1
			if left >= k.heapLength {
				break
			}
			right := left + 1
			child := left
			if right < k.heapLength && pfHeapLess(k.heapF[right], k.heapNode[right], k.heapF[left], k.heapNode[left]) {
				child = right
			}
			if !pfHeapLess(k.heapF[child], k.heapNode[child], lastF, lastNode) {
				break
			}
			k.heapF[index] = k.heapF[child]
			k.heapNode[index] = k.heapNode[child]
			index = child
		}
		k.heapF[index] = lastF
		k.heapNode[index] = lastNode
	}
	return firstNode
}

func (k *pathfindingKernel) stagePathfindingTrace(this js.Value, args []js.Value) any {
	fixtureJs := args[0]
	k.fixtureLen = args[2].Int()
	if k.fixtureLen == pfFixtureBytes {
		js.CopyBytesToGo(k.fixture[:], fixtureJs)
	}
	return nil
}

func (k *pathfindingKernel) runPathfindingTrace() int32 {
	if k.fixtureLen != pfFixtureBytes {
		return 1
	}
	if k.read32(0) != 256 || k.read32(8) != 4096 {
		return 2
	}

	clear(k.astarSeen[:])
	clear(k.astarClosed[:])

	const mapOffset = 24
	const entityOffset = mapOffset + 65536
	const pathOffset = entityOffset + 4096*8
	const controlOffset = pathOffset + 128*8

	var stamp uint16
	var state uint32 = 0xa1427b39
	var pathDigest uint32 = 0x13198a2e
	var tieDigest uint32 = 0x03707344
	var expanded uint32
	k.frontierOperations = 0
	var systemUpdates uint32
	var drawCommands uint32
	var audioEvents uint32

	for request := uint32(0); request < 128; request++ {
		stamp++
		k.heapLength = 0
		reqAt := pathOffset + int(request)*8
		start := int32(k.read16(reqAt) + k.read16(reqAt+2)*256)
		goal := int32(k.read16(reqAt+4) + k.read16(reqAt+6)*256)
		gx := goal & 255
		gy := goal >> 8
		k.astarSeen[start] = stamp
		k.astarG[start] = 0
		k.astarParent[start] = -1
		initH := pfAbs((start&255)-gx) + pfAbs((start>>8)-gy)
		if !k.heapPush(uint32(start), uint32(initH)) {
			return 3
		}
		var requestTie uint32 = 0x85a308d3
		for k.heapLength > 0 {
			node := int32(k.heapPop())
			f := k.poppedF
			if k.astarClosed[node] == stamp {
				continue
			}
			requestTie = pfMix(pfMix(requestTie, f), uint32(node))
			k.astarClosed[node] = stamp
			expanded++
			state = pfMix(state, uint32(node)^(request<<16)^uint32(k.astarG[node]))
			if node == goal {
				break
			}
			x := node & 255
			y := node >> 8
			nextCost := k.astarG[node] + 1
			for i := 0; i < 4; i++ {
				var next int32
				switch i {
				case 0:
					if y > 0 {
						next = node - 256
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
					if x < 255 {
						next = node + 1
					} else {
						next = -1
					}
				default:
					if y < 255 {
						next = node + 256
					} else {
						next = -1
					}
				}
				if next < 0 {
					continue
				}
				if k.fixture[mapOffset+int(next)] != 0 || k.astarClosed[next] == stamp {
					continue
				}
				if k.astarSeen[next] != stamp || nextCost < k.astarG[next] {
					k.astarSeen[next] = stamp
					k.astarG[next] = nextCost
					k.astarParent[next] = node
					estimate := nextCost + pfAbs((next&255)-gx) + pfAbs((next>>8)-gy)
					if !k.heapPush(uint32(next), uint32(estimate)) {
						return 3
					}
				}
			}
		}
		var requestPath uint32 = 0xa4093822
		if k.astarClosed[goal] == stamp {
			node := goal
			for node >= 0 {
				requestPath = pfMix(requestPath, uint32(node))
				node = k.astarParent[node]
			}
		} else {
			requestPath = pfMix(requestPath, 0xffffffff)
		}
		pathDigest = pfMix(pfMix(pathDigest, request), requestPath)
		tieDigest = pfMix(pfMix(tieDigest, request), requestTie)
	}

	for entity := 0; entity < pfEntities; entity++ {
		at := entityOffset + entity*8
		k.entityX[entity] = uint16(k.read16(at))
		k.entityY[entity] = uint16(k.read16(at + 2))
		k.entityVx[entity] = int8(int32(k.read16(at+4)) - 3)
		k.entityVy[entity] = int8(int32(k.read16(at+6)) - 3)
	}

	var ecs uint32 = 0x299f31d0
	var animation uint32 = 0x082efa98
	var draw uint32 = 0xec4e6c89
	var audio uint32 = 0x452821e6

	for frame := uint32(0); frame < 1800; frame++ {
		control := k.read32(controlOffset + int(frame)*4)
		cx := int32(control & 1)
		cy := int32((control >> 1) & 1)
		animBits := (frame << 12) ^ ((control >> 16) & 15)
		for entity := uint32(0); entity < pfEntities; entity++ {
			nx := uint32((int32(k.entityX[entity]) + int32(k.entityVx[entity]) + cx + 256) & 255)
			ny := uint32((int32(k.entityY[entity]) + int32(k.entityVy[entity]) + cy + 256) & 255)
			k.entityX[entity] = uint16(nx)
			k.entityY[entity] = uint16(ny)
			packed := nx ^ (ny << 8) ^ entity ^ control
			ecs = pfMix(ecs, packed)
			state = pfMix(state, packed)
			systemUpdates++
			animation = pfMix(animation, entity^animBits)
			draw = pfMix(pfMix(pfMix(draw, entity), nx), ny)
			drawCommands++
		}
		if (control & 1023) == 0 {
			audio = pfMix(pfMix(audio, frame), control)
			audioEvents++
		}
	}

	semantic := state
	semantic = pfMix(semantic, pathDigest)
	semantic = pfMix(semantic, tieDigest)
	semantic = pfMix(semantic, ecs)
	semantic = pfMix(semantic, animation)
	semantic = pfMix(semantic, draw)
	semantic = pfMix(semantic, audio)

	k.results[0] = semantic
	k.results[1] = pathDigest
	k.results[2] = tieDigest
	k.results[3] = ecs
	k.results[4] = animation
	k.results[5] = draw
	k.results[6] = audio
	k.results[7] = systemUpdates
	k.results[8] = expanded
	k.results[9] = k.frontierOperations
	k.results[10] = drawCommands
	k.results[11] = audioEvents
	return 0
}

//go:wasmexport pathfinding_trace_staged
func pathfindingTraceStaged() int32 {
	return globalKernel.runPathfindingTrace()
}

//go:wasmexport pathfinding_trace_out
func pathfindingTraceOut(i uint32) uint32 {
	return globalKernel.results[i]
}

func (k *pathfindingKernel) pathfindingTrace(this js.Value, args []js.Value) any {
	k.stagePathfindingTrace(this, args)
	status := k.runPathfindingTrace()
	if status != 0 {
		return int(status)
	}
	resBytes := unsafe.Slice((*byte)(unsafe.Pointer(&k.results[0])), len(k.results)*4)
	js.CopyBytesToJS(asUint8Array(args[1]), resBytes)
	return 0
}

func main() {
	uint8ArrayCtor = js.Global().Get("Uint8Array")
	done := make(chan struct{})
	disposed := false

	stageFn := js.FuncOf(globalKernel.stagePathfindingTrace)
	legacyFn := js.FuncOf(globalKernel.pathfindingTrace)
	disposeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if !disposed {
			disposed = true
			close(done)
		}
		return nil
	})
	defer stageFn.Release()
	defer legacyFn.Release()
	defer disposeFn.Release()

	obj := js.Global().Get("Object").New()
	obj.Set("stage_pathfinding_trace", stageFn)
	obj.Set("pathfinding_trace", legacyFn)
	obj.Set("__dispose", disposeFn)
	js.Global().Set("goKernels", obj)
	<-done
}
