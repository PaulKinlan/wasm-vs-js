// text-regex-log-scan Go (GOOS=js GOARCH=wasm) Track A kernel — exact mirror
// of scan_log.dart / scan_log.c: same 20 SAFE_PATTERNS, same first-byte
// dispatch buckets, same url-tail/ipv4/status matchers, same counters
// (candidateStarts, prefixComparisons, tailComparisons).

package main

import (
	"syscall/js"
	"unsafe"
)

var (
	uint8ArrayCtor = js.Global().Get("Uint8Array")

	patternPrefixes = [20]string{
		"http://", "https://", "ws://", "wss://", "ftp://", "asset://", "api://",
		"cdn://", "ip=", "client-ip:", "source-ip:", "dest-ip:", "peer-ip:",
		"origin-ip:", "status=", "code=", "http-status:", "response-status:",
		"result-status:", "status-code:",
	}
	patternMatchers = [20]int{
		1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3,
	}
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

func isUrlTail(b byte) bool {
	return (b >= 97 && b <= 122) || (b >= 48 && b <= 57) ||
		b == 46 || b == 47 || b == 95 || b == 45
}

type scanKernel struct {
	data             []byte
	outId            []uint32
	outStart         []uint32
	outEnd           []uint32
	buckets          [256 * 5]int
	stagedLen        int
	stagedCap        int
	stagedMatchCount int
	stagedCs         int
	stagedPc         int
	stagedTc         int
}

var scanInst = &scanKernel{}

func (k *scanKernel) stageScanLog(
	bytesJs js.Value,
	dataLen int,
	_ js.Value,
	_ js.Value,
	_ js.Value,
	outCap int,
	_ js.Value,
	_ js.Value,
	_ js.Value,
	_ js.Value,
) {
	if dataLen < 0 {
		dataLen = 0
	}
	if cap(k.data) < dataLen {
		k.data = make([]byte, dataLen)
	} else {
		k.data = k.data[:dataLen]
	}
	if dataLen > 0 {
		js.CopyBytesToGo(k.data, bytesJs)
	}
	k.stagedLen = dataLen

	if outCap < 0 {
		outCap = 0
	}
	if cap(k.outId) < outCap {
		k.outId = make([]uint32, outCap)
		k.outStart = make([]uint32, outCap)
		k.outEnd = make([]uint32, outCap)
	} else {
		k.outId = k.outId[:outCap]
		k.outStart = k.outStart[:outCap]
		k.outEnd = k.outEnd[:outCap]
	}
	k.stagedCap = outCap
}

//go:wasmexport scan_log_staged
func scanLogStagedExport() int32 {
	return int32(scanInst.scanLogStaged())
}

func (k *scanKernel) scanLogStaged() int {
	dataLen := k.stagedLen
	outCap := k.stagedCap

	const maxBucket = 4
	for b := 0; b < 256; b++ {
		k.buckets[b*(maxBucket+1)] = 0
	}
	for p := 0; p < len(patternPrefixes); p++ {
		first := int(patternPrefixes[p][0])
		slot := first * (maxBucket + 1)
		cnt := k.buckets[slot]
		k.buckets[slot+1+cnt] = p
		k.buckets[slot] = cnt + 1
	}

	data := k.data
	outId := k.outId
	outStart := k.outStart
	outEnd := k.outEnd

	matchCount := 0
	candidateStarts := 0
	prefixComparisons := 0
	tailComparisons := 0

	for start := 0; start < dataLen; start++ {
		slot := int(data[start]) * (maxBucket + 1)
		cnt := k.buckets[slot]
		for bi := 0; bi < cnt; bi++ {
			patternIndex := k.buckets[slot+1+bi]
			candidateStarts++
			prefix := patternPrefixes[patternIndex]
			matched := true
			for idx := 0; idx < len(prefix); idx++ {
				if start+idx >= dataLen {
					matched = false
					break
				}
				prefixComparisons++
				if data[start+idx] != prefix[idx] {
					matched = false
					break
				}
			}
			if !matched {
				continue
			}
			cursor := start + len(prefix)
			end := -1
			switch patternMatchers[patternIndex] {
			case 1:
				// url-tail
				s0 := cursor
				c := cursor
				for c < dataLen && c-s0 < 96 {
					tailComparisons++
					if !isUrlTail(data[c]) {
						break
					}
					c++
				}
				if c == s0 {
					end = -1
				} else if c-s0 == 96 && c < dataLen && isUrlTail(data[c]) {
					tailComparisons++
					end = -1
				} else {
					end = c
				}
			case 2:
				// ipv4
				c := cursor
				failed := false
				for octet := 0; octet < 4; octet++ {
					s1 := c
					value := 0
					for c < dataLen && c-s1 < 3 {
						b := data[c]
						tailComparisons++
						if b < 48 || b > 57 {
							break
						}
						value = value*10 + int(b) - 48
						c++
					}
					digits := c - s1
					if digits == 0 || value > 255 || (digits > 1 && data[s1] == 48) {
						failed = true
						break
					}
					if octet < 3 {
						if c >= dataLen {
							failed = true
							break
						}
						tailComparisons++
						if data[c] != 46 {
							failed = true
							break
						}
						c++
					}
				}
				if !failed {
					if c < dataLen {
						tailComparisons++
						if (data[c] >= 48 && data[c] <= 57) || data[c] == 46 {
							end = -1
						} else {
							end = c
						}
					} else {
						end = c
					}
				}
			default:
				// status
				if cursor+3 > dataLen {
					end = -1
				} else {
					value := 0
					ok := true
					for idx := 0; idx < 3; idx++ {
						b := data[cursor+idx]
						tailComparisons++
						if b < 48 || b > 57 {
							ok = false
							break
						}
						value = value*10 + int(b) - 48
					}
					if ok && (value < 100 || value > 599) {
						ok = false
					}
					if !ok {
						end = -1
					} else {
						endp := cursor + 3
						if endp < dataLen {
							tailComparisons++
							if data[endp] >= 48 && data[endp] <= 57 {
								end = -1
							} else {
								end = endp
							}
						} else {
							end = endp
						}
					}
				}
			}
			if end >= 0 && matchCount < outCap {
				outId[matchCount] = uint32(patternIndex)
				outStart[matchCount] = uint32(start)
				outEnd[matchCount] = uint32(end)
				matchCount++
			}
		}
	}

	k.stagedMatchCount = matchCount
	k.stagedCs = candidateStarts
	k.stagedPc = prefixComparisons
	k.stagedTc = tailComparisons
	return matchCount
}

func (k *scanKernel) readScanLogOut(
	outIdJs js.Value,
	outStartJs js.Value,
	outEndJs js.Value,
	csJs js.Value,
	pcJs js.Value,
	tcJs js.Value,
) {
	if k.stagedMatchCount > 0 {
		copyU32ToJS(outIdJs, k.outId[:k.stagedMatchCount])
		copyU32ToJS(outStartJs, k.outStart[:k.stagedMatchCount])
		copyU32ToJS(outEndJs, k.outEnd[:k.stagedMatchCount])
	}
	csJs.SetIndex(0, uint32(k.stagedCs))
	pcJs.SetIndex(0, uint32(k.stagedPc))
	tcJs.SetIndex(0, uint32(k.stagedTc))
}

func (k *scanKernel) scanLog(
	bytesJs js.Value,
	dataLen int,
	outIdJs js.Value,
	outStartJs js.Value,
	outEndJs js.Value,
	outCap int,
	scratchJs js.Value,
	csJs js.Value,
	pcJs js.Value,
	tcJs js.Value,
) int {
	k.stageScanLog(bytesJs, dataLen, outIdJs, outStartJs, outEndJs, outCap, scratchJs, csJs, pcJs, tcJs)
	matchCount := k.scanLogStaged()
	k.readScanLogOut(outIdJs, outStartJs, outEndJs, csJs, pcJs, tcJs)
	return matchCount
}

func main() {
	done := make(chan struct{})
	disposed := false
	kernel := scanInst

	obj := js.Global().Get("Object").New()
	obj.Set("stage_scan_log", js.FuncOf(func(this js.Value, args []js.Value) any {
		kernel.stageScanLog(
			args[0],
			args[1].Int(),
			args[2],
			args[3],
			args[4],
			args[5].Int(),
			args[6],
			args[7],
			args[8],
			args[9],
		)
		return nil
	}))
	obj.Set("read_scan_log_out", js.FuncOf(func(this js.Value, args []js.Value) any {
		kernel.readScanLogOut(args[0], args[1], args[2], args[3], args[4], args[5])
		return nil
	}))
	obj.Set("scan_log", js.FuncOf(func(this js.Value, args []js.Value) any {
		return kernel.scanLog(
			args[0],
			args[1].Int(),
			args[2],
			args[3],
			args[4],
			args[5].Int(),
			args[6],
			args[7],
			args[8],
			args[9],
		)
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
